import {grid} from './table';
import { authorOf, reviewRenderer, dateOf, RESTYLED_FORMATTING } from './review';
import { docFromJSON } from '../../model/document';
import { commentMarker, commentPoint, marker, markNotes, readNotes, type OfficeNote } from './notes';
import { CONTENTS_TEXT, FIELD_TEXT, INTERNAL_LINK, ODF_CONTENTS, ODF_FIELDS, ODF_PLACES } from './fields';
import { placeOdfNotes } from './footnotes';
import JSZip from 'jszip';
import {Mark,type Node as PMNode} from 'prosemirror-model';
import {schema} from '../../model/schema';
import {round} from '../../model/units';
import {DEFAULT_HEADER_FOOTER, DEFAULT_PAGE, emptyHeaderFooter, pageDimensionsPt, type HeaderFooterContent} from '../../model/page';
import type {DocumentFormat} from '../types';
import {openOfficeArchive} from './archive';
import {budgetOf,byteLength} from './limits';
import {extension,readTrackedChanges,REVIEW_NS} from './odt-changes';
import {LIST_STEP,bulletStyle,displayedBullet,displayedNumber,knownBullet,numberStyle} from './numbering';
import {ownFormatting,repeatsStyle,type ListMembership,type StyleText} from '../../model/formatting';
import {DEFAULT_FONT,DEFAULT_FONT_SIZE,PARAGRAPH_STYLES,styleDef} from '../../model/styles';
import {XML,attribute,checkBreaks,child,children,withoutStyleMarks,readableMarks,descendants,documentContent,escape,exportImage,guardArchive,imageNode,map,notSupported,packagePath,resolvePage,safeLink,xml,fontAllowed} from './common';

const mime='application/vnd.oasis.opendocument.text';
const ns={fp:REVIEW_NS,loext:'urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0',dc:'http://purl.org/dc/elements/1.1/',office:'urn:oasis:names:tc:opendocument:xmlns:office:1.0',text:'urn:oasis:names:tc:opendocument:xmlns:text:1.0',style:'urn:oasis:names:tc:opendocument:xmlns:style:1.0',table:'urn:oasis:names:tc:opendocument:xmlns:table:1.0',draw:'urn:oasis:names:tc:opendocument:xmlns:drawing:1.0',fo:'urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0',svg:'urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0',xlink:'http://www.w3.org/1999/xlink'};
const namespaces=Object.entries(ns).map(([prefix,uri])=>'xmlns:'+prefix+'="'+uri+'"').join(' ')+' office:version="1.3"';
function length(value:string|undefined) {
  if (!value) return undefined;
  const [,number,unit]=/^(-?\d+(?:\.\d+)?)(pt|in|cm|mm|pc|px)$/.exec(value)??[];
  if (!number) return notSupported('an unsupported measurement');
  const points=Number(number)*({pt:1,in:72,cm:72/2.54,mm:72/25.4,pc:12,px:.75}[unit]!);
  if (!Number.isFinite(points)||Math.abs(points)>10_000) return notSupported('a measurement outside the editor limits');
  return points;
}
function count(value:string|undefined,limit:number) {
  const n=Number(value??1);
  if (!Number.isSafeInteger(n)||n<1||n>limit) return notSupported('an excessive repetition or span');
  return n;
}
const OWN_FORMATS:Record<string,string[]>={'font-weight':['bold'],'font-style':['italic'],'text-underline-style':['underline'],'text-line-through-style':['strike'],'font-family':['fontFamily'],'font-name':['fontFamily'],
  'font-size':['fontSize'],color:['color'],'use-window-font-color':['color'],'background-color':['highlight'],'text-position':['superscript','subscript']};
const alignments:Record<string,string>={start:'left',end:'right',left:'left',right:'right',center:'center',justify:'justify'};
const color=(value:string|undefined)=>value&&/^#[0-9a-f]{6}$/i.test(value)?value:undefined;
const nodeName=(node:Element)=>Object.entries(ns).find(([,uri])=>uri===node.namespaceURI)?.[0]+':'+node.localName;

export const odtFormat:DocumentFormat={
  id:'odt',label:'OpenDocument text (.odt)',extension:'odt',mimeType:mime,
  async import(file,filename) {
    if(file.size>16*1024*1024) throw new Error('ODT packages must be 16 MiB or smaller.');
    const zip=await openOfficeArchive(await file.arrayBuffer());
    guardArchive(zip);
    const budget=budgetOf(zip);
    const imageBudget={count:0,pixels:0,encodedBytes:0};
    if(await zip.file('mimetype')?.async('string')!==mime) return notSupported('an unsupported OpenDocument format');
    const content=(await xml(zip,'content.xml'))!;
    const manifest=await xml(zip,'META-INF/manifest.xml',true);
    if(manifest&&descendants(manifest,'encryption-data').length) return notSupported('encrypted files');
    const styles=await xml(zip,'styles.xml',true);
    if(nodeName(content)!=='office:document-content') return notSupported('an unsupported OpenDocument content part');
    for(const root of [content,styles]) {
      if(!root) continue;
      for(const [tag,label] of Object.entries({script:'scripts','event-listeners':'event handlers',section:'sections',object:'embedded objects',plugin:'embedded plugins','text-box':'floating text boxes'})) {
        if(descendants(root,tag).length) notSupported(label);
      }
    }
    const body=child(child(content,'body'),'text');
    if(!body) throw new Error('ODT document body is missing.');
    const warnings=new Set<string>();
    if(styles&&descendants(styles,'note').length) return notSupported('footnotes outside the text');
    const placedNotes=placeOdfNotes(content,body,styles);
    if(placedNotes) warnings.add(placedNotes);
    const {changes,structures,breaks}=await readTrackedChanges(body,warnings,budget);
    const roots=[styles,content].filter((root):root is Element=>!!root);
    const collect=(tag:string)=>new Map(roots.flatMap(root=>descendants(root,tag)).map(el=>[attribute(el,'name'),el]));
    const definitions=collect('style');
    const lists=collect('list-style');
    const defaults=new Map(roots.flatMap(root=>descendants(root,'default-style')).reverse().map(el=>[attribute(el,'family'),el]));
    const layouts=new Map(roots.flatMap(root=>descendants(root,'page-layout')).reverse().map(el=>[attribute(el,'name'),el]));
    if(changes.size) warnings.add('Pending OpenDocument text changes remain editable. Imported changes are stored under your account, with source author names and dates retained as supplied by the file.');
    const faces=new Map(roots.flatMap(root=>descendants(root,'font-face')).map(face=>[
      attribute(face,'name'),attribute(face,'font-family')?.replace(/^['"]|['"]$/g,''),
    ]));
    const notes=new Map<string,OfficeNote>();
    const commentRanges=new Set(descendants(body,'annotation-end').map(end=>attribute(end,'name')));
    const noteText=(parent:Element):string=>Array.from(parent.childNodes).map(item=>{
      if(item.nodeType!==1) return item.nodeType===3?item.textContent??'':'';
      const element=item as Element;
      switch(nodeName(element)){
        case 'text:span':case 'text:a':warnings.add('The formatting of comments is not kept.');return noteText(element);
        case 'text:s':{const spaces=count(attribute(element,'c'),4096);budget.produce(spaces);return ' '.repeat(spaces);}
        case 'text:tab':return '\t';
        case 'text:line-break':return '\n';
        default:return notSupported('non-text OpenDocument comments');
      }
    }).join('');
    const masters=roots.flatMap(root=>descendants(root,'master-page'));
    let masterName='Standard';
    let currentMaster=masterName;
    const pageLayout=(name:string|undefined,header=false,footer=false)=>{
      const layout=layouts.get(name)??null;
      const props=child(layout,'page-layout-properties');
      if (!props) return null;
      if (Number(attribute(child(props,'columns'),'column-count')??1)>1) return notSupported('a multi-column section layout');
      // Header and footer areas lie inside the page margins of an OpenDocument layout.
      const area=(tag:string,used:boolean)=>{
        const size=used?child(child(layout,tag),'header-footer-properties'):null;
        return length(attribute(size,'min-height')??attribute(size,'height'))??0;
      };
      const margin=(side:string)=>length(attribute(props,'margin-'+side)??attribute(props,'margin'))??72;
      const normal=pageDimensionsPt(DEFAULT_PAGE);
      const page=resolvePage(length(attribute(props,'page-width'))??normal.width,length(attribute(props,'page-height'))??normal.height,{
        top:round(margin('top')+area('header-style',header)),right:margin('right'),
        bottom:round(margin('bottom')+area('footer-style',footer)),left:margin('left'),
      });
      return {page,headerMargin:margin('top'),footerMargin:margin('bottom')};
    };
    const masterLayout=(master:Element|null)=>pageLayout(attribute(master,'page-layout-name'),!!child(master,'header'),!!child(master,'footer'));
    const layoutOf=(name:string)=>{
      const master=masters.find(el=>attribute(el,'name')===name);
      if (!master) return notSupported('an unknown section layout');
      if (JSON.stringify(readHeaders(master))!==JSON.stringify({...readHeaders(firstMaster()),differentFirstPage:false,firstHeader:emptyHeaderFooter(),firstFooter:emptyHeaderFooter()}))
        return notSupported('headers or footers that differ between sections');
      return masterLayout(master)?.page??notSupported('an unavailable section layout');
    };
    const firstMaster=()=>masters.find(el=>attribute(el,'name')===masterName)??masters[0]??null;
    /** Find the pending decision a node refers to. Each decision must stay attached to the document. */
    const structureOf=(node:Element,scope:string)=>{
      const id=extension(node,'change-id');
      if (!id) return null;
      const change=structures.get(id);
      if (!change||change.scope!==scope||(change.used&&scope!=='paragraph'&&scope!=='cell')) return notSupported('an incomplete tracked structure change');
      change.used=true;
      return change;
    };
    const decision=(change:NonNullable<ReturnType<typeof structureOf>>,before:Record<string,unknown>|null)=>
      change.mark.type.create({...change.mark.attrs,before}).attrs;
    const pageDecision=(name:string)=>{
      const change=[...structures.values()].find(item=>item.scope==='page'&&extension(item.region,'master-page')===name);
      if (!change) return null;
      change.used=true;
      const before=pageLayout(extension(change.region,'before-layout'),!!child(firstMaster(),'header'),!!child(firstMaster(),'footer'));
      return decision(change,before&&{page:before.page});
    };
    const styleChain=(name:string|undefined,family:string)=>{
      const chain:Element[]=[];
      const seen=new Set<string>();
      while(name&&definitions.has(name)){
        if(seen.has(name)||chain.length>=12) return notSupported('cyclic or deeply nested OpenDocument styles');
        seen.add(name);
        const style=definitions.get(name)!;
        chain.unshift(style);
        name=attribute(style,'parent-style-name');
      }
      const fallback=defaults.get(family);
      if(fallback) chain.unshift(fallback);
      return chain;
    };
    function marks(styles:Element[], inherited:Mark[]):Mark[] {
      const result=new Map(inherited.map(mark=>[mark.type.name,mark]));
      for(const definition of styles){
        const p=child(definition,'text-properties');
        if(['text-transform','font-variant','text-shadow','text-outline','font-relief','text-emphasize'].some(key=>!['none','normal','false',undefined].includes(attribute(p,key))))
          warnings.add('Some OpenDocument text effects are unavailable in the editor and may look different.');
        for(const [type,key,off] of [['bold','font-weight','normal'],['italic','font-style','normal'],['underline','text-underline-style','none'],['strike','text-line-through-style','none']]){
          const setting=attribute(p,key);
          if(setting===off) result.delete(type);
          else if(setting) result.set(type,schema.mark(type));
        }
        const face=attribute(p,'font-name');
        const font=attribute(p,'font-family')?.replace(/^['"]|['"]$/g,'')??(face?faces.get(face)??face:undefined);
        if (font) warnings.add('Office typefaces are retained by name. Unavailable fonts use local substitutes.');
        if(font&&fontAllowed(font)) result.set('fontFamily',schema.mark('fontFamily',{family:font}));
        else if(font) warnings.add('Some font names require substitution.');
        const fontSize=attribute(p,'font-size');
        if(fontSize?.endsWith('%')) warnings.add('Relative font sizes may differ.');
        else if(fontSize) result.set('fontSize',schema.mark('fontSize',{size:length(fontSize)}));
        for(const [type,key] of [['color','color'],['highlight','background-color']]){
          const value=color(attribute(p,key));
          if(value) result.set(type,schema.mark(type,{color:value}));
          else if(attribute(p,key)==='transparent') result.delete(type);
        }
        if(attribute(p,'use-window-font-color')==='true') result.delete('color');
        const position=attribute(p,'text-position');
        if(position) for(const type of ['superscript','subscript']) result.delete(type);
        if(position?.startsWith('super')) result.set('superscript',schema.mark('superscript'));
        if(position?.startsWith('sub')) result.set('subscript',schema.mark('subscript'));
      }
      return [...result.values()];
    }
    for(const change of changes.values()) if(change.mark.attrs.kind==='formatting') {
      const old=change.beforeStyle;
      if (!old) {
        warnings.add('The file omits previous formatting. These formatting changes can only be accepted.');
        continue;
      }
      const definition=definitions.get(old);
      if (!definition||attribute(definition,'family')!=='text') return notSupported('a missing prior text style');
      change.mark=change.mark.type.create({...change.mark.attrs,before:Mark.setFrom(marks([definition],[])).map(m=>m.toJSON())});
    }
    /** Import would show text that Writer hides. */
    function refuseHidden(element:Element,chain:Element[]) {
      const hidden=chain.map(definition=>attribute(child(definition,'text-properties'),'display')).filter(Boolean).at(-1)==='none';
      if(hidden&&(element.textContent||['s','tab','image'].some(tag=>descendants(element,tag).length))) notSupported('hidden text');
    }
    /** The paragraph that is read now. Its color is left out where the editor's own style has the same one. */
    const place:{style:string;sameColor?:boolean;cell:string|null;paragraph:string|null}={style:'normal',cell:null,paragraph:null};
    const shown=(marks:Mark[])=>readableMarks(marks,!!place.sameColor||marks.some(mark=>mark.type.name==='color'),place.style,place.cell,place.paragraph);
    async function inline(parent:Element,active:Mark[],restyled?:{style:string;previous:string;text:StyleText}):Promise<PMNode[]> {
      const result:PMNode[]=[];
      let insertion: string | undefined;
      for(const item of Array.from(parent.childNodes)){
        await budget.pause();
        const marksHere=insertion?[...active,changes.get(insertion)!.mark]:active;
        if(item.nodeType===3&&item.textContent){
          if(restyled&&marksHere.some(mark=>mark.attrs.kind==='formatting'&&mark.attrs.before)) warnings.add(RESTYLED_FORMATTING);
          budget.produce(byteLength(item.textContent)+marksHere.reduce((size,mark)=>size+byteLength(mark.attrs.href??''),0));
          result.push(schema.text(item.textContent,shown(marksHere)));
          continue;
        }
        if(item.nodeType!==1) continue;
        const element=item as Element;
        const tag=nodeName(element);
        if(marksHere.some(mark=>mark.type===schema.marks.reviewChange)&&!['text:span','text:s','text:change-end'].includes(tag))
          return notSupported('non-text content inside a tracked change');
        switch(tag){
          case 'text:change-start':
            insertion=attribute(element,'change-id');
            break;
          case 'text:change-end':
            if(insertion!==attribute(element,'change-id')) return notSupported('overlapping tracked text changes');
            insertion=undefined;
            break;
          case 'text:change':{
            const change=changes.get(attribute(element,'change-id')??'');
            if(!change) return notSupported('an unknown tracked change');
            if(change.text) result.push(...await inline(change.text,[...active,change.mark],restyled));
            break;
          }
          case 'text:span':{
            const chain=styleChain(attribute(element,'style-name'),'text');
            refuseHidden(element,chain);
            const own=marks(chain,marksHere);
            const types=chain.flatMap(definition=>Array.from(child(definition,'text-properties')?.attributes??[])).flatMap(setting=>OWN_FORMATS[setting.localName]??[]);
            if(restyled&&repeatsStyle(types,own.map(mark=>mark.toJSON()),restyled.text,restyled.style,restyled.previous))
              warnings.add('Some text sets formatting that its new paragraph style also has. Rejecting the style changes that formatting too.');
            result.push(...await inline(element,restyled?withoutStyleMarks(own,restyled.style):own,restyled));break;
          }
          case 'text:a':{
            const href=attribute(element,'href')??'',internal=href.startsWith('#');
            if(internal) warnings.add(INTERNAL_LINK);
            result.push(...await inline(element,internal?marksHere:[...marksHere,schema.mark('link',{href:safeLink(href)})],restyled));
            break;
          }
          case 'text:s':{
            // One short element can stand for thousands of spaces.
            const spaces=count(attribute(element,'c'),4096);
            budget.produce(spaces);
            result.push(schema.text(' '.repeat(spaces),shown(marksHere)));
            break;
          }
          case 'text:tab':result.push(schema.text('\t',shown(active)));break;
          case 'text:line-break':result.push(schema.node('hard_break'));break;
          case 'text:soft-page-break':break;
          case 'office:annotation':{
            const name=attribute(element,'name')??'point-'+notes.size;
            if(!/^[\w.-]{1,100}$/.test(name)||notes.has(name)||notes.size>=100) return notSupported('invalid OpenDocument comments');
            const paragraphs=children(element,'p');
            if(children(element).some(el=>!['creator','date','p'].includes(el.localName))) return notSupported('non-text OpenDocument comments');
            notes.set(name,{parent:attribute(element,'parent-name'),resolved:attribute(element,'resolved')==='true',body:paragraphs.map(noteText).join('\n'),author:child(element,'creator')?.textContent??'',date:child(element,'date')?.textContent??''});
            // Writer ends a comment only when it belongs to selected text.
            result.push(...commentRanges.has(name)?[commentMarker('start',name)]:commentPoint(name));
            break;
          }
          case 'office:annotation-end':{
            const name=attribute(element,'name')??'';
            if(!notes.has(name)) return notSupported('an OpenDocument comment without its opening anchor');
            result.push(commentMarker('end',name));break;
          }
          case 'draw:frame':{
            let wrap='inline';
            for(const definition of styleChain(attribute(element,'style-name'),'graphic')) {
              const clip=attribute(child(definition,'graphic-properties'),'clip');
              // Importing the whole image would show what the author cropped away.
              const sides=/^rect\(([^()]*)\)$/.exec(clip??'')?.[1].split(/[\s,]+/).filter(Boolean);
              // Up to half a point is rounding. A negative side adds a margin.
              if(clip&&clip!=='auto'&&(sides?.length!==4||sides.some(side=>side!=='auto'&&!((/^-?0+(\.0+)?$/.test(side)?0:length(side))!<=.5)))) return notSupported('a cropped image');
            }
            if(attribute(element,'transform')) warnings.add('Image rotation is not kept.');
            if(attribute(element,'anchor-type')!=='as-char') {
              const graphic=child(definitions.get(attribute(element,'style-name')??'')??null,'graphic-properties');
              const align=attribute(graphic,'horizontal-pos');
              const centered=align==='center' && attribute(graphic,'wrap')==='none';
              if (attribute(element,'anchor-type')!=='paragraph'||(!centered && !['left','right'].includes(align??''))||
                attribute(graphic,'vertical-pos')!=='top'||attribute(graphic,'vertical-rel')!=='paragraph'||
                attribute(graphic,'horizontal-rel')!=='paragraph'||(!centered && attribute(graphic,'wrap')!=='parallel'))
                return notSupported('a positioned floating image');
              wrap=centered?'block':align!;
              warnings.add('Floating images use paragraph alignment. Text wrapping distances may differ.');
            }
            const image=child(element,'image');
            if(!image||children(element,'image').length!==1) return notSupported('a non-image frame or alternate image');
            result.push(await imageNode(zip,imageBudget,warnings,packagePath('',attribute(image,'href')??''),{
              wrap,alt:child(element,'title')?.textContent??attribute(element,'name'),width:(length(attribute(element,'width'))||0)/.75||undefined,height:(length(attribute(element,'height'))||0)/.75||undefined,
            }));break;
          }
          default:
            if(ODF_PLACES.has(tag)) break;
            if(!ODF_FIELDS.has(tag)) return notSupported('unsupported inline content ('+element.localName+')');
            warnings.add(FIELD_TEXT);
            result.push(...await inline(element,marksHere,restyled));
        }
      }
      if(insertion) return notSupported('an unclosed tracked text change');
      return result;
    }
    function paragraphAttributes(name:string|undefined,level:number|undefined,depth:number,definition:Element|null) {
      const chain=styleChain(name,'paragraph');
      const own=(definition:Element|undefined)=>Object.fromEntries(Array.from(child(definition??null,'paragraph-properties')?.attributes??[]).map(attr=>[attr.localName,attr.value]));
      const defs:Record<string,string>=Object.assign({},...chain.map(own));
      const nativeName=chain.map(definition=>attribute(definition,'name')).reverse().find(id=>/^(Title|Subtitle|Heading_20_[1-6])$/.test(id??''));
      const heading=level??Number(nativeName?.match(/Heading_20_([1-6])/)?.[1]??0);
      const style=heading?'h'+heading:nativeName==='Title'?'title':nativeName==='Subtitle'?'subtitle':'normal';
      const def=styleDef(style);
      let indent=length(defs['margin-left']??defs.margin)??0, firstIndent=length(defs['text-indent'])??0;
      if (depth) {
        // The list level sets the position unless the paragraph's own style does.
        const direct=own(chain.at(-1));
        const label=child(child(definition,'list-level-properties'),'list-level-label-alignment');
        // Text left of its place in the editor's list would lie on the marker.
        indent=Math.max(0,(length(direct['margin-left']??attribute(label,'margin-left'))??LIST_STEP*depth)-LIST_STEP*depth);
        firstIndent=Math.max(0,length(direct['text-indent'])??0);
      }
      const space=(key:string,normal:number)=>{
        const value=length(defs[key]??defs.margin);
        return value===undefined||value===normal?null:value;
      };
      const align=alignments[defs['text-align']]??'left';
      const attrs={style,align:align==='left'?null:align,indent:round(indent),firstIndent,rightIndent:length(defs['margin-right']??defs.margin)??0,
        lineHeight:/^\d+(?:\.\d+)?%$/.test(defs['line-height']??'')?Number(defs['line-height'].slice(0,-1))/100:null,
        spaceBefore:space('margin-top',def.spaceBefore),spaceAfter:space('margin-bottom',def.spaceAfter)};
      return {attrs,chain,defs};
    }
    function readMembership(source:string|undefined):{list?:ListMembership|null} {
      if (!source) return {};
      if (source==='none') return {list:null};
      const [,type,listStyle,order]=/^(bullet_list|ordered_list) ([a-z-]{1,32}) (\d{1,6})$/.exec(source)??[];
      return type?{list:{type:type as ListMembership['type'],listStyle,order:Number(order)}}:notSupported('an invalid previous list');
    }
    const numbered=new Map<string,number>();
    const outline=new Map((styles?descendants(styles,'outline-level-style'):[]).map(part=>[Number(attribute(part,'level')),part]));
    let sectionCount=0;
    async function blocks(parent:Element,depth=0,definition:Element|null=null,listName?:string):Promise<PMNode[]> {
      const result:PMNode[]=[];
      for(const el of children(parent)){
        switch(nodeName(el)){
          case 'text:p':case 'text:h':{
            await budget.pause();
            const name=attribute(el,'style-name');
            const level=el.localName==='h'?count(attribute(el,'outline-level'),6):undefined;
            const {attrs,chain,defs}=paragraphAttributes(name,level,depth,definition);
            if (level && attribute(outline.get(level)??null,'num-format')) warnings.add('The numbers of headings are not kept.');
            const master=chain.map(definition=>attribute(definition,'master-page-name')).filter(Boolean).at(-1);
            const section=master && currentMaster!==master && result.length>0;
            if (master && parent===body) {
              if (section) {
                if (++sectionCount>100) return notSupported('excessive section layouts');
                result.push(schema.node('page_break',{section:layoutOf(master),formatChange:pageDecision(master)}));
                warnings.add('Section page sizes and margins are preserved. Pagination may differ from Writer.');
              } else if (!result.length) masterName=master;
              currentMaster=master;
            } else if (master && currentMaster!==master) return notSupported('a nested section layout');
            if(Object.entries(defs).some(([key,value])=>/^border(-(top|right|bottom|left))?$/.test(key)&&value!=='none')||
                !['transparent',undefined].includes(defs['background-color'])||
                chain.some(definition=>['tab-stops','drop-cap'].some(tag=>children(child(child(definition,'paragraph-properties'),tag)).length)))
              warnings.add('Paragraph borders, shading and tab stops are not kept.');
            if(defs['line-height']&&!attrs.lineHeight) warnings.add('An exact line height was replaced with the editor default.');
            if(name&&!/^([PT]\d+|FP\d+|Standard|Text_20_body|Title|Subtitle|Heading_20_[1-6]|List_20_Paragraph)$/.test(name))
              warnings.add('Custom style definitions are converted to editable formatting. Their original names are not retained.');
            if(!section&&defs['break-before']==='page') result.push(schema.node('page_break'));
            const change=structureOf(el,'paragraph');
            let formatChange=null;
            let restyled:{style:string;previous:string;text:StyleText}|undefined;
            refuseHidden(el,chain);
            if (change) {
              const old=extension(change.region,'before-paragraph');
              const heading=/^h([1-6])$/.exec(extension(change.region,'before-name')??'');
              if (old&&!definitions.has(old)) return notSupported('a missing prior paragraph style');
              const list=readMembership(extension(change.region,'before-list'));
              const before=old?paragraphAttributes(old,heading?Number(heading[1]):undefined,list.list===undefined?depth:list.list?1:0,null).attrs:null;
              if (before) {
                const formats=(name:Element[],style:string)=>withoutStyleMarks(marks(name,[]),style).map(mark=>mark.toJSON()).sort((a,b)=>a.type<b.type?-1:1);
                const text:StyleText={before:formats(styleChain(old,'paragraph'),before.style),after:formats(chain,attrs.style)};
                if (JSON.stringify(text.before)!==JSON.stringify(text.after)) restyled={style:attrs.style,previous:before.style,text};
              }
              formatChange=decision(change,before&&{...before,...list,...(restyled&&{text:restyled.text})});
            }
            const all=marks(chain,[]);
            const kept=withoutStyleMarks(all,attrs.style);
            Object.assign(place,{style:attrs.style,sameColor:all.some(mark=>mark.type.name==='color'&&!kept.includes(mark)),paragraph:color(defs['background-color'])??null});
            const content=await inline(el,kept,restyled);
            const breakChange=breaks.get(el)?.attrs??null;
            if(content.length||breakChange||formatChange||defs['break-before']!=='page') result.push(schema.node('paragraph',{...attrs,breakChange,formatChange},content));
            if(defs['break-after']==='page') result.push(schema.node('page_break'));
            break;
          }
          case 'text:list':{
            const styleName=attribute(el,'style-name')??listName;
            const definition=children(lists.get(styleName)??null).find(item=>attribute(item,'level')===String(depth+1));
            if(!definition||!['list-level-style-bullet','list-level-style-number'].includes(definition.localName)) return notSupported('a nested or custom list numbering style');
            const ordered=definition.localName==='list-level-style-number';
            const numbers:Record<string,string>={'1':'decimal',a:'lower-alpha',A:'upper-alpha',i:'lower-roman',I:'upper-roman'};
            const shown=ordered?numbers[attribute(definition,'num-format')??'1']??notSupported('custom list numbering'):'';
            const glyph=attribute(definition,'bullet-char')??'•';
            if(!ordered&&!knownBullet(glyph)) warnings.add('Some OpenDocument bullet symbols are replaced with the editor bullets.');
            const listStyle=ordered?numberStyle(shown,depth):bulletStyle(glyph);
            // A continued list carries on from the list it names, or from the previous list of the same style.
            const earlier=attribute(el,'continue-list')?numbered.get('#'+attribute(el,'continue-list')):
              attribute(el,'continue-numbering')==='true'?numbered.get(styleName+'|'+depth):undefined;
            const start=attribute(child(el,'list-item'),'start-value')??attribute(definition,'start-value');
            const order=earlier!==undefined&&!attribute(child(el,'list-item'),'start-value')?earlier:count(start,100_000);
            const items:PMNode[]=[];
            for(const item of children(el)){
              if(item.localName!=='list-item'||(items.length&&attribute(item,'start-value'))) return notSupported('a custom list item');
              const inside=await blocks(item,depth+1,definition,styleName);
              if(inside[0]?.type.name!=='paragraph') inside.unshift(schema.node('paragraph'));
              items.push(schema.node('list_item',null,inside));
            }
            for(const key of [styleName+'|'+depth,'#'+(attribute(el,'id')??'')]) numbered.set(key,order+items.length);
            result.push(schema.node(ordered?'ordered_list':'bullet_list',{listStyle,...(ordered&&{order})},items));
            break;
          }
          case 'table:table':{
            const rows:PMNode[]=[];
            const readRow=async(row:Element,header:boolean)=>{
              if(count(attribute(row,'number-rows-repeated'),1)!==1) return;
              if(!['visible',undefined].includes(attribute(row,'visibility'))) return notSupported('hidden table rows');
              const cells:PMNode[]=[];
              const source=children(row);
              if(source.length>100) return notSupported('an invalid or oversized Office table');
              for(const cell of source){
                if(cell.localName==='covered-table-cell') {
                  if(cell.textContent?.trim()) return notSupported('hidden text in a covered OpenDocument cell');
                  continue;
                }
                if(cell.localName!=='table-cell'||count(attribute(cell,'number-columns-repeated'),1)!==1) return notSupported('a repeated or unsupported table cell');
                const colspan=count(attribute(cell,'number-columns-spanned'),40);
                const rowspan=count(attribute(cell,'number-rows-spanned'),50);
                const shade=(definition:Element|null)=>color(attribute(child(definition,'table-cell-properties'),'background-color'))??null;
                const background=styleChain(attribute(cell,'style-name'),'table-cell').map(shade).filter(Boolean).at(-1)??null, outer=place.cell;
                place.cell=background??outer;
                const content=await blocks(cell);
                place.cell=outer;
                const change=structureOf(cell,'cell');
                const formatChange=change&&decision(change,{background:color(extension(change.region,'before-background'))??null});
                cells.push(schema.node(header?'table_header':'table_cell',{colspan,rowspan,formatChange,background},content.length?content:[schema.node('paragraph')]));
              }
              const change=structureOf(row,'row');
              rows.push(schema.node('table_row',{rowChange:change&&decision(change,null)},cells));
            };
            for(const row of children(el)){
              if(row.localName==='table-row') await readRow(row,false);
              else if(row.localName==='table-header-rows') for(const head of children(row)) {
                if(head.localName!=='table-row') return notSupported('an unsupported table structure');
                await readRow(head,true);
              }
              else if(!['table-column','table-columns'].includes(row.localName)) return notSupported('an unsupported table structure');
            }
            warnings.add('Table widths and borders may differ.');
            const table=schema.node('table',null,rows);
            grid(table);
            result.push(table);break;
          }
          case 'text:sequence-decls':break;
          case 'text:index-title':result.push(...await blocks(el));break;
          default:
            if(ODF_CONTENTS.has(nodeName(el))){
              warnings.add(CONTENTS_TEXT);
              result.push(...await blocks(child(el,'index-body')??el));
              break;
            }
            return notSupported('unsupported document content ('+el.localName+')');
        }
      }
      return result;
    }
    const readHeaders=(master:Element|null)=>{
    const hf=structuredClone(DEFAULT_HEADER_FOOTER);
    for(const part of children(master)){
      if(!['header','header-first','footer','footer-first'].includes(part.localName)) return notSupported('a different left-page header or footer');
      if(attribute(part,'display')==='false') continue;
      const first=part.localName.endsWith('-first');
      const footer=part.localName.startsWith('footer');
      const slots=first?(footer?hf.firstFooter:hf.firstHeader):(footer?hf.footer:hf.header);
      hf.differentFirstPage ||= first;
      for(const paragraph of children(part)){
        if(nodeName(paragraph)!=='text:p') return notSupported('non-paragraph content in a header or footer');
        refuseHidden(paragraph,styleChain(attribute(paragraph,'style-name'),'paragraph'));
        const properties=styleChain(attribute(paragraph,'style-name'),'paragraph').map(style=>attribute(child(style,'paragraph-properties'),'text-align')).filter(Boolean);
        const align=(alignments[properties.at(-1)??'start']??'left');
        if(align==='justify') return notSupported('a justified header or footer');
        const slot=align as keyof HeaderFooterContent;
        let value='';
        for(const item of Array.from(paragraph.childNodes)){
          if(item.nodeType===3){value+=item.textContent;continue;}
          if(item.nodeType!==1) continue;
          const el=item as Element;
          if(nodeName(el)==='text:page-number') value+='{page}';
          else if(nodeName(el)==='text:page-count') value+='{pages}';
          else if(value.length>1000) return notSupported('a header or footer that is too long');
          else if(nodeName(el)==='text:s') value+=' '.repeat(count(attribute(el,'c'),1024));
          else return notSupported('formatted or dynamic content in a header or footer');
        }
        if(slots[slot]&&value) return notSupported('a multi-line header or footer');
        slots[slot]=value;
      }
    }
    return hf;
    };
    const blocksInOrder=checkBreaks(await blocks(body));
    const hf=readHeaders(firstMaster());
    const layout=masterLayout(firstMaster());
    const page=layout?.page;
    if(layout&&child(firstMaster(),'header')) hf.headerMargin=layout.headerMargin;
    if(layout&&child(firstMaster(),'footer')) hf.footerMargin=layout.footerMargin;
    const pageChange=pageDecision(attribute(firstMaster(),'name')??'');
    if([...structures.values()].some(change=>!change.used)) return notSupported('an incomplete tracked structure change');
    if(structures.size) warnings.add('Pending formatting, page setup and table changes can be accepted or rejected.');
    if(notes.size) warnings.add('OpenDocument comments will be saved under your account. Original author and date labels are preserved inside the comment text.');
    return {title:filename.replace(/\.odt$/i,''),...readNotes(docFromJSON(documentContent(blocksInOrder,page,hf,pageChange)),notes),warnings:[...warnings]};
  },
  async export({doc,comments}){
    const renderText=reviewRenderer();
    doc=markNotes(doc,comments);
    const hf=doc.attrs.headerFooter;
    checkBreaks(doc.content.content);
    if(hf.startNumber!==1) return notSupported('custom starting page numbers');
    if(doc.attrs.page.color!=='#ffffff') return notSupported('a custom page background');
    const zip=new JSZip();
    zip.file('mimetype',mime,{compression:'STORE'});
    const sections:typeof DEFAULT_PAGE[]=[];
    const styles=new Map<string,string>();
    const listStyles=new Map<string,string>();
    const images:string[]=[];
    const revisions:string[]=[];
    function style(family:string,properties:string,parent=''){
      const key=family+(parent?'" style:parent-style-name="'+parent:'')+'|'+properties;
      if(!styles.has(key)) styles.set(key,'FP'+(styles.size+1));
      return styles.get(key)!;
    }
    function inline(node:PMNode):string{
      const point=marker(node);
      if(point){
        const name='office-note-'+point.id;
        const note=comments[Number(point.id)];
        const thread=[note,...note.replies];
        const names=thread.map((_,i)=>i?name+'-reply-'+i:name);
        if(point.edge==='end') return names.reverse().map(id=>'<office:annotation-end office:name="'+id+'"/>').join('');
        return thread.map((item,i)=>{
          const flags=i?' loext:parent-name="'+name+'"':note.resolved?' loext:resolved="true"':'';
          return '<office:annotation office:name="'+names[i]+'"'+flags+'><dc:creator>'+escape(item.authorName)+'</dc:creator><dc:date>'+new Date(item.createdAt).toISOString()+'</dc:date>'+
            item.body.split('\n').map(line=>'<text:p>'+escape(line)+'</text:p>').join('')+'</office:annotation>';
        }).join('');
      }
      if(node.type.name==='hard_break') return '<text:line-break/>';
      if(node.type.name==='image'){
        const image=exportImage(zip,'Pictures',images.length+1,node);
        images.push('<manifest:file-entry manifest:full-path="'+image.path+'" manifest:media-type="'+image.type+'"/>');
        const centered=node.attrs.wrap==='block';
        const position=node.attrs.wrap==='inline'?'text:anchor-type="as-char"':
          'text:anchor-type="paragraph" draw:style-name="'+style('graphic','<style:graphic-properties style:wrap="'+(centered?'none':'parallel')+'" style:vertical-pos="top" style:vertical-rel="paragraph" style:horizontal-pos="'+(centered?'center':node.attrs.wrap)+'" style:horizontal-rel="paragraph"/>')+'"';
        return '<draw:frame '+position+' svg:width="'+(node.attrs.width??96)*.75+'pt" svg:height="'+(node.attrs.height??96)*.75+'pt"><svg:title>'+escape(node.attrs.alt??'')+'</svg:title><draw:image xlink:href="'+image.path+'" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/></draw:frame>';
      }
      if(!node.isText) return notSupported('an unsupported inline element');
      let body=escape(node.text??'').replace(/ +/g,text=>'<text:s text:c="'+text.length+'"/>').replace(/\t/g,'<text:tab/>');
      const output=textProperties(node.marks,body);
      const props=output.props;
      body=output.body;
      body=props.length?'<text:span text:style-name="'+style('text','<style:text-properties '+props.join(' ')+'/>')+'">'+body+'</text:span>':body;
      return body;
    }
    const OFF:Record<string,string>={bold:'fo:font-weight="normal"',italic:'fo:font-style="normal"',underline:'style:text-underline-style="none"',
      strike:'style:text-line-through-style="none"',highlight:'fo:background-color="transparent"',superscript:'style:text-position="0% 100%"',subscript:'style:text-position="0% 100%"'};
    /** The paragraph style that supplies text formatting while its change is pending. */
    let styled:{style:string;after:StyleText['after']}|null=null;
    const toMarks=(formats:StyleText['after'])=>formats.map(format=>schema.markFromJSON(format));
    function textProperties(marks:readonly Mark[],body:string) {
      const props:string[]=[];
      if(styled) {
        const {set,off}=ownFormatting(marks.map(mark=>mark.toJSON()),styled.after,styled.style);
        for(const type of off) if(!/script$/.test(type)||!set.some(format=>/script$/.test(format.type))) props.push(OFF[type]);
        marks=[...marks.filter(mark=>['link','reviewChange'].includes(mark.type.name)),...toMarks(set)];
      }
      for(const mark of marks){
        const attr=(name:string,value:unknown)=>props.push(name+'="'+escape(value)+'"');
        switch(mark.type.name){
          case 'reviewChange':break;
          case 'bold':attr('fo:font-weight','bold');break;
          case 'italic':attr('fo:font-style','italic');break;
          case 'underline':attr('style:text-underline-style','solid');break;
          case 'strike':attr('style:text-line-through-style','solid');break;
          case 'fontFamily':attr('fo:font-family',mark.attrs.family);break;
          case 'fontSize':attr('fo:font-size',mark.attrs.size+'pt');break;
          case 'color':attr('fo:color',mark.attrs.color);break;
          case 'highlight':attr('fo:background-color',mark.attrs.color);break;
          case 'subscript':attr('style:text-position','sub 58%');break;
          case 'superscript':attr('style:text-position','super 58%');break;
          case 'link':body='<text:a xlink:href="'+escape(safeLink(mark.attrs.href))+'" xlink:type="simple">'+body+'</text:a>';break;
          default:return notSupported('an unsupported text style');
        }
      }
      return {body,props};
    }
    function revision(review:Mark,body:string,paragraphs?:string) {
      const id='change-'+(revisions.length+1);
      const kind=review.attrs.kind==='formatting'?'format-change':review.attrs.kind;
      let oldStyle='';
      if(kind==='format-change' && review.attrs.before) {
        // This style stands alone, so it lists all of the previous formatting.
        const context=styled;
        styled=null;
        const {props}=textProperties(review.attrs.before.map((item:unknown)=>schema.markFromJSON(item)),'');
        styled=context;
        oldStyle=' fp:before-style="'+style('text','<style:text-properties '+props.join(' ')+'/>')+'"';
      }
      const date=dateOf(review);
      if(!date) throw new Error('OpenDocument export requires dated tracked changes. Use DOCX or FuzzyPeanut document to keep these changes editable.');
      const meta='<office:change-info><dc:creator>'+escape(authorOf(review))+'</dc:creator>'+
        '<dc:date>'+date+'</dc:date></office:change-info>';
      revisions.push('<text:changed-region xml:id="'+id+'" text:id="'+id+'"><text:'+kind+oldStyle+'>'+meta+
        (kind==='deletion'?(paragraphs??'<text:p>'+body+'</text:p>'):'')+'</text:'+kind+'></text:changed-region>');
      return kind==='deletion'?'<text:change text:change-id="'+id+'"/>':
        '<text:change-start text:change-id="'+id+'"/>'+body+'<text:change-end text:change-id="'+id+'"/>';
    }
    const styleName=(id:string)=>id==='title'?'Title':id==='subtitle'?'Subtitle':/^h/.test(id)?'Heading_20_'+id[1]:'Standard';
    function paragraphStyle(attrs:Record<string,any>,depth=0,formats?:StyleText['after']) {
      const left=attrs.indent+LIST_STEP*depth;
      const first=depth&&!attrs.firstIndent?-LIST_STEP/2:attrs.firstIndent;
      const space=(name:string,value:number|null)=>value==null?'':' fo:margin-'+name+'="'+value+'pt"';
      return style('paragraph','<style:paragraph-properties'+(attrs.align?' fo:text-align="'+escape(attrs.align)+'"':'')+' fo:margin-left="'+left+'pt" fo:text-indent="'+first+'pt"'+
        space('top',attrs.spaceBefore)+space('bottom',attrs.spaceAfter)+' fo:margin-right="'+attrs.rightIndent+'pt"'+(attrs.lineHeight?' fo:line-height="'+(attrs.lineHeight*100)+'%"':'')+'/>'+
        (formats?.length?'<style:text-properties '+textProperties(toMarks(formats),'').props.join(' ')+'/>':''),styleName(attrs.style));
    }
    /** Record a decision OpenDocument cannot express and return the reference that ties it to its node. */
    function structure(change:PMNode['attrs'],scope:string,before='') {
      const review=schema.marks.reviewChange.create({...change,before:null});
      const date=dateOf(review);
      if(!date) throw new Error('OpenDocument export requires dated tracked changes. Use DOCX or FuzzyPeanut document to keep these changes editable.');
      const id='change-'+(revisions.length+1);
      const kind=change.kind==='formatting'?'format-change':change.kind;
      revisions.push('<text:changed-region xml:id="'+id+'" text:id="'+id+'"><text:'+kind+' fp:scope="'+scope+'"'+before+'><office:change-info><dc:creator>'+escape(authorOf(review))+'</dc:creator><dc:date>'+date+'</dc:date></office:change-info></text:'+kind+'></text:changed-region>');
      return id;
    }
    const membership=(list:ListMembership|null)=>list?list.type+' '+list.listStyle+' '+list.order:'none';
    const paragraphs:PMNode[]=[];
    doc.descendants(node=>{if(node.type.name==='paragraph') paragraphs.push(node);return !node.isTextblock;});
    let order=0;
    // A pending insertion ends at the start of the next paragraph. A pending deletion joins both paragraphs.
    let prefix='';
    let joined='';
    function openTag(node:PMNode,depth:number) {
      const attrs=node.attrs;
      let reference='';
      if(attrs.formatChange) {
        const old=attrs.formatChange.before;
        const was=old?.list===undefined?depth:old.list?1:0;
        const id=structure(attrs.formatChange,'paragraph',old?' fp:before-paragraph="'+paragraphStyle(old,was,old.text?.before)+'" fp:before-name="'+escape(old.style)+'"'+(old.list===undefined?'':' fp:before-list="'+membership(old.list)+'"'):'');
        reference=' fp:change-id="'+id+'"';
      }
      const heading=/^h[1-6]$/.test(attrs.style);
      const tag=heading?'text:h':'text:p';
      return {tag,reference,open:'<'+tag+' text:style-name="'+paragraphStyle(attrs,depth,attrs.formatChange?.before?.text?.after)+'"'+(heading?' text:outline-level="'+attrs.style.slice(1)+'"':'')+reference};
    }
    function block(node:PMNode,depth=0):string{
      const attrs=node.attrs;
      switch(node.type.name){
        case 'paragraph':{
          const next=paragraphs[++order];
          const {tag,open}=joined?{tag:joined,open:''}:openTag(node,depth);
          const text=attrs.formatChange?.before?.text as StyleText|undefined;
          styled=text?{style:attrs.style,after:text.after}:null;
          let body=(open&&open+'>')+prefix+renderText(node,inline,revision);
          styled=null;
          prefix='';joined='';
          if(!attrs.breakChange) return body+'</'+tag+'>';
          const boundary=schema.marks.reviewChange.create(attrs.breakChange);
          if(boundary.attrs.kind==='insertion') {
            const pair=revision(boundary,'');
            const end=pair.indexOf('<text:change-end');
            prefix=pair.slice(end);
            return body+pair.slice(0,end)+'</'+tag+'>';
          }
          const parts=['<text:p/>',openTag(next,depth).open+'/>'];
          const split=node===itemEnd?'<text:list>'+parts.map(part=>'<text:list-item>'+part+'</text:list-item>').join('')+'</text:list>':parts.join('');
          joined=tag;
          return body+revision(boundary,'',split);
        }
        case 'page_break':
          if (attrs.section) {
            if (attrs.section.color!=='#ffffff') return notSupported('custom section paper colors');
            sections.push(attrs.section);
            if(attrs.formatChange) structure(attrs.formatChange,'page',pagePrior(attrs.formatChange,'Paper'+(sections.length-1)));
            return '<text:p text:style-name="Section'+sections.length+'"/>';
          }
          return '<text:p text:style-name="'+style('paragraph','<style:paragraph-properties fo:break-before="page"/>')+'"/>';
        case 'ordered_list':case 'bullet_list':{
          const ordered=node.type.name==='ordered_list';
          if(depth>9) return notSupported('lists nested more than ten levels');
          const shown=ordered?displayedNumber(attrs.listStyle,depth):displayedBullet(attrs.listStyle,depth);
          const key=[ordered?'number':'bullet',depth+1,ordered?attrs.order:1,shown].join('|');
          if(!listStyles.has(key)) listStyles.set(key,'List'+(listStyles.size+1));
          let items='';
          node.forEach((item,_,index)=>{
            const last=item.lastChild!;
            // Joining two items also joins the list items that hold them.
            if(!joined) items+=(index?'</text:list-item>':'')+'<text:list-item>';
            item.forEach(child=>{
              if(child===last&&child.attrs.breakChange) itemEnd=child;
              items+=block(child,child.type.name==='paragraph'||/_list$/.test(child.type.name)?depth+1:0);
            });
          });
          return '<text:list text:style-name="'+listStyles.get(key)+'">'+items+'</text:list-item></text:list>';
        }
        case 'table': {
          const {width,rows}=grid(node);
          const covered='<table:covered-table-cell/>';
          const rendered=rows.map((row,index)=>'<table:table-row'+rowReference(node.child(index))+'>'+row.map(({cell,continuation})=>{
            const {rowspan,colspan}=cell.attrs;
            if (continuation) return covered.repeat(colspan);
            const down=rowspan>1?' table:number-rows-spanned="'+rowspan+'"':'';
            const across=colspan>1?' table:number-columns-spanned="'+colspan+'"':'';
            return '<table:table-cell table:style-name="'+cellStyle(cell.attrs.background)+'"'+cellReference(cell)+across+down+'>'+map(cell,child=>block(child))+'</table:table-cell>'+covered.repeat(colspan-1);
          }).join('')+'</table:table-row>');
          let heads=0;
          while(heads<rows.length&&rows[heads].every(slot=>slot.cell.type.name==='table_header')) heads++;
          const header=heads?'<table:table-header-rows>'+rendered.splice(0,heads).join('')+'</table:table-header-rows>':'';
          return '<table:table><table:table-column table:number-columns-repeated="'+width+'"/>'+header+rendered.join('')+'</table:table>';
        }
        default:return notSupported('an unsupported document structure ('+node.type.name+')');
      }
    }
    let itemEnd:PMNode|null=null;
    const rowReference=(row:PMNode)=>row.attrs.rowChange?' fp:change-id="'+structure(row.attrs.rowChange,'row')+'"':'';
    const cellReference=(cell:PMNode)=>{
      const change=cell.attrs.formatChange;
      return change?' fp:change-id="'+structure(change,'cell',' fp:before-background="'+escape(change.before?.background??'none')+'"')+'"':'';
    };
    const cellStyle=(background:string|null)=>style('table-cell','<style:table-cell-properties fo:border="0.75pt solid #000000" fo:padding="5pt"'+(background?' fo:background-color="'+escape(background)+'"':'')+'/>');
    const layouts:string[]=[];
    function pagePrior(change:PMNode['attrs'],master:string) {
      if(!change.before) return ' fp:master-page="'+master+'"';
      if(change.before.page.color!=='#ffffff') return notSupported('a custom page background');
      const name='Before'+(layouts.length+1);
      layouts.push(pageLayout(name,change.before.page));
      return ' fp:master-page="'+master+'" fp:before-layout="'+name+'"';
    }
    const used=(...slots:HeaderFooterContent[])=>slots.some(slot=>Object.values(slot).some(Boolean))||hf.differentFirstPage;
    function pageLayout(name:string,page:typeof DEFAULT_PAGE) {
      const {width,height}=pageDimensionsPt(page);
      const {top,right,bottom,left}=page.margins;
      const area=(tag:string,present:boolean,margin:number,edge:number)=>{
        if(!present) return {margin,xml:''};
        if(margin<=edge) return notSupported('a header or footer outside the page margin');
        return {margin:edge,xml:'<style:'+tag+'><style:header-footer-properties fo:min-height="'+round(margin-edge)+'pt"/></style:'+tag+'>'};
      };
      const header=area('header-style',used(hf.header),top,hf.headerMargin), footer=area('footer-style',used(hf.footer),bottom,hf.footerMargin);
      return `<style:page-layout style:name="${name}"><style:page-layout-properties fo:page-width="${width}pt" fo:page-height="${height}pt" style:print-orientation="${page.orientation}" fo:margin-top="${header.margin}pt" fo:margin-right="${right}pt" fo:margin-bottom="${footer.margin}pt" fo:margin-left="${left}pt"/>${header.xml}${footer.xml}</style:page-layout>`;
    }
    function headerOrFooter(tag:string,slots:HeaderFooterContent,first=false){
      const paragraphs=Object.entries(slots).filter(([,value])=>value).map(([align,value])=>{
        const name=style('paragraph','<style:paragraph-properties fo:text-align="'+align+'"/>');
        const content=value.split(/(\{pages?\}|\{title\}|\{date\})/).map((part:string)=>{
          if(part==='{page}') return '<text:page-number text:select-page="current"/>';
          if(part==='{pages}') return '<text:page-count/>';
          if(part==='{title}'||part==='{date}') return notSupported('dynamic title or date in a header or footer');
          return escape(part);
        }).join('');
        return '<text:p text:style-name="'+name+'">'+content+'</text:p>';
      }).join('');
      return paragraphs||first?'<style:'+tag+'>'+(paragraphs||'<text:p/>')+'</style:'+tag+'>':'';
    }
    if(doc.attrs.formatChange) structure(doc.attrs.formatChange,'page',pagePrior(doc.attrs.formatChange,'Standard'));
    const body=map(doc,node=>block(node));
    // Every later section repeats the document header and footer. Only the first page can differ.
    const shared=headerOrFooter('header',hf.header,used(hf.header))+headerOrFooter('footer',hf.footer,used(hf.footer));
    const parts=hf.differentFirstPage?headerOrFooter('header',hf.header,true)+headerOrFooter('header-first',hf.firstHeader,true)+headerOrFooter('footer',hf.footer,true)+headerOrFooter('footer-first',hf.firstFooter,true):shared;
    const sectionStyles=sections.map((_,i)=>'<style:style style:name="Section'+(i+1)+'" style:family="paragraph" style:master-page-name="Paper'+i+'"><style:paragraph-properties fo:break-before="page"/></style:style>').join('');
    const sectionLayouts=layouts.join('')+sections.map((part,i)=>pageLayout('Layout'+i,part)).join('');
    const sectionMasters=sections.map((_,i)=>`<style:master-page style:name="Paper${i}" style:page-layout-name="Layout${i}">${shared}</style:master-page>`).join('');
    const automatic=sectionStyles+[...styles].map(([key,name])=>'<style:style style:name="'+name+'" style:family="'+key.slice(0,key.indexOf('|'))+'">'+key.slice(key.indexOf('|')+1)+'</style:style>').join('')
      +[...listStyles].map(([key,name])=>{
        const [kind,level,start,shown]=key.split('|');
        const formats:Record<string,string>={decimal:'1','lower-alpha':'a','upper-alpha':'A','lower-roman':'i','upper-roman':'I'};
        const position='<style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-18pt" fo:margin-left="'+Number(level)*LIST_STEP+'pt"/></style:list-level-properties>';
        return '<text:list-style style:name="'+name+'">'+(kind==='bullet'?'<text:list-level-style-bullet text:level="'+level+'" text:bullet-char="'+shown+'">'+position+'</text:list-level-style-bullet>':
          '<text:list-level-style-number text:level="'+level+'" style:num-format="'+formats[shown]+'" text:start-value="'+start+'" style:num-suffix=".">'+position+'</text:list-level-style-number>')+'</text:list-style>';
      }).join('');
    const page=doc.attrs.page??DEFAULT_PAGE;
    const textStyle=(size:number,color?:string,italic?:boolean)=>'<style:text-properties fo:font-family="'+DEFAULT_FONT+'" fo:font-size="'+size+'pt"'+(color?' fo:color="'+color+'"':'')+(italic?' fo:font-style="italic"':'')+'/>';
    const named='<style:default-style style:family="paragraph">'+textStyle(DEFAULT_FONT_SIZE)+'</style:default-style>'+PARAGRAPH_STYLES.map(def=>{
      const id=styleName(def.id);
      if(def.id==='normal') return '<style:style style:name="Standard" style:family="paragraph"/>';
      return '<style:style style:name="'+id+'" style:display-name="'+id.replaceAll('_20_',' ')+'" style:family="paragraph" style:parent-style-name="Standard"'+(/^h/.test(def.id)?' style:default-outline-level="'+def.outlineLevel+'"':'')+'>'+
        '<style:paragraph-properties fo:margin-top="'+def.spaceBefore+'pt" fo:margin-bottom="'+def.spaceAfter+'pt" fo:keep-with-next="always"/>'+textStyle(def.fontSize,def.color,def.italic)+'</style:style>';
    }).join('');
    zip.file('content.xml',XML+'<office:document-content '+namespaces+'><office:automatic-styles>'+automatic+'</office:automatic-styles><office:body><office:text>'+(revisions.length?'<text:tracked-changes text:track-changes="false">'+revisions.join('')+'</text:tracked-changes>':'')+body+'</office:text></office:body></office:document-content>');
    zip.file('styles.xml',XML+'<office:document-styles '+namespaces+'><office:styles>'+named+'</office:styles><office:automatic-styles>'+automatic+sectionLayouts+pageLayout('Layout',page)+'</office:automatic-styles><office:master-styles><style:master-page style:name="Standard" style:page-layout-name="Layout">'+parts+'</style:master-page>'+sectionMasters+'</office:master-styles></office:document-styles>');
    zip.file('META-INF/manifest.xml',XML+'<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3"><manifest:file-entry manifest:full-path="/" manifest:media-type="'+mime+'" manifest:version="1.3"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/><manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>'+images.join('')+'</manifest:manifest>');
    return new Blob([await zip.generateAsync({type:'arraybuffer',compression:'DEFLATE'})],{type:mime});
  },
};
