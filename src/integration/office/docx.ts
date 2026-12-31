import {grid} from './table';
import { authorOf, reviewRenderer, dateOf, RESTYLED_FORMATTING, sourceChange } from './review';
import { docFromJSON } from '../../model/document';
import { commentMarker, commentPoint, marker, markNotes, readNotes, type OfficeNote } from './notes';
import { CONTENTS_TEXT, FIELD_TEXT, INTERNAL_LINK, keepContents, keepFieldText, symbolText } from './fields';
import { placeWordNotes } from './footnotes';
import JSZip from 'jszip';
import {Mark,type Node as PMNode} from 'prosemirror-model';
import {schema} from '../../model/schema';
import {DEFAULT_HEADER_FOOTER, DEFAULT_PAGE, pageDimensionsPt, type HeaderFooterContent} from '../../model/page';
import type {DocumentFormat,ExportInput} from '../types';
import {openOfficeArchive} from './archive';
import {budgetOf,byteLength} from './limits';
import {LIST_STEP,listBuilder,wordList,wordNumbering,type WordList} from './numbering';
import {PARAGRAPH_PROPERTIES,ownFormatting,repeatsStyle,type ListMembership,type StyleText} from '../../model/formatting';
import {DEFAULT_FONT,DEFAULT_FONT_SIZE,PARAGRAPH_STYLES,styleDef} from '../../model/styles';
import {XML,attribute,checkBreaks,child,children,withoutStyleMarks,readableMarks,descendants,documentContent,escape,exportImage,guardArchive,imageNode,map,notSupported,packagePath,resolvePage,safeLink,xml,fontAllowed} from './common';

const word='http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const relation='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const rels='http://schemas.openxmlformats.org/package/2006/relationships';
const mime='application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const namespaces=`xmlns:w="${word}" xmlns:r="${relation}" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"`;
const value=(node:Element|null,key:string)=>attribute(child(node,key),'val');
const numeric=(input:string|undefined,divisor=1)=>{
  if (input===undefined) return undefined;
  if (!/^-?\d+$/.test(input)) throw new Error('Invalid DOCX measurement.');
  const result=Number(input)/divisor;
  if (!Number.isFinite(result) || Math.abs(result)>10_000) throw new Error('DOCX measurement is out of range.');
  return result;
};
const wordStyle=(name:string)=>name==='title'?'Title':name==='subtitle'?'Subtitle':/^h[1-6]$/.test(name)?'Heading'+name.slice(1):'Normal';
function editorStyle(id:string) {
  const normalized=id.replace(/[ -]/g,'').toLowerCase();
  return /^heading[1-6]$/.test(normalized)?'h'+normalized.at(-1):['title','subtitle'].includes(normalized)?normalized:'normal';
}

/** Read a tracked move as the deletion and insertion it stands for. Each side stays a pending decision. */
function splitMoves(root:Element) {
  const moves=[...descendants(root,'moveFrom'),...descendants(root,'moveTo')];
  const rename=(element:Element,name:string)=>{
    const next=root.ownerDocument.createElementNS(word,'w:'+name);
    for (const item of Array.from(element.attributes)) next.setAttributeNS(item.namespaceURI,item.name,item.value);
    next.append(...Array.from(element.childNodes));
    element.replaceWith(next);
    return next;
  };
  for (const move of moves) {
    if (move.localName==='moveTo') {rename(move,'ins');continue;}
    for (const part of descendants(rename(move,'del'),'t')) rename(part,'delText');
  }
  for (const tag of ['moveFromRangeStart','moveFromRangeEnd','moveToRangeStart','moveToRangeEnd'])
    for (const mark of descendants(root,tag)) mark.remove();
  return moves.length>0;
}

/** Word marks a tracked row and also its text. The row decision covers both when the same author made them. */
function foldRowText(root:Element) {
  for (const row of descendants(root,'tr')) {
    const change=children(row,'trPr').flatMap(props=>children(props)).find(el=>['ins','del'].includes(el.localName));
    if (!change) continue;
    for (const inner of descendants(row,change.localName)) {
      if (inner===change || attribute(inner,'author')!==attribute(change,'author')) continue;
      if (inner.parentElement?.localName==='rPr') {inner.remove();continue;}
      if (inner.parentElement?.localName!=='p') continue;
      for (const part of descendants(inner,'delText')) {
        const text=root.ownerDocument.createElementNS(word,'w:t');
        text.textContent=part.textContent;
        part.replaceWith(text);
      }
      inner.replaceWith(...Array.from(inner.childNodes));
    }
  }
}

const NOTE_PARTS=['commentRangeStart','commentRangeEnd'];
/** The nearest earlier sibling, looking past comment anchors, which may divide one change. */
function precedingContent(node:Element) {
  let previous=node.previousElementSibling;
  while (previous && (NOTE_PARTS.includes(previous.localName) ||
    (previous.localName==='r' && !!child(previous,'commentReference') && children(previous).every(el=>['rPr','commentReference'].includes(el.localName)))))
    previous=previous.previousElementSibling;
  return previous;
}
const sameOrigin=(a:Element|null,b:Element|null)=>!!a&&!!b&&a.localName===b.localName&&
  attribute(a,'author')===attribute(b,'author')&&attribute(a,'date')===attribute(b,'date');

const serialize=(node:Element)=>new XMLSerializer().serializeToString(node);
/** Compare two property lists after leaving out the parts the caller handles itself. */
function sameProperties(a:Element|null,b:Element|null,except:string[]) {
  const values=(node:Element|null)=>children(node).filter(el=>!except.includes(el.localName)&&!el.localName.endsWith('Change')).map(serialize).sort();
  return JSON.stringify(values(a))===JSON.stringify(values(b));
}
const OWN_FORMATS:Record<string,string[]>={b:['bold'],i:['italic'],u:['underline'],strike:['strike'],rFonts:['fontFamily'],sz:['fontSize'],color:['color'],shd:['highlight'],vertAlign:['superscript','subscript']};
const PAGE_PARTS=['pgSz','pgMar'];
const PARAGRAPH_PARTS=['pStyle','numPr','spacing','ind','jc','rPr','sectPr'];

async function readDocx(file:Blob,filename:string) {
  if (file.size>16*1024*1024) throw new Error('DOCX packages must be 16 MiB or smaller.');
  const zip=await openOfficeArchive(await file.arrayBuffer());
  guardArchive(zip);
  const budget=budgetOf(zip);
  const imageBudget={count:0,pixels:0,encodedBytes:0};
  const root=(await xml(zip,'word/document.xml'))!;
  if (root.namespaceURI!==word || root.localName!=='document') return notSupported('an unsupported Word document format');
  const body=child(root,'body');
  if (!body) throw new Error('DOCX document body is missing.');
  const relationships=await xml(zip,'word/_rels/document.xml.rels',true);
  const relationshipsById=new Map(children(relationships,'Relationship').map(link=>[attribute(link,'Id'),link]));
  const styleXml=await xml(zip,'word/styles.xml',true);
  const placedNotes=await placeWordNotes(zip,root,body,relationshipsById,styleXml);
  if ([...relationshipsById.values()].some(ref=>attribute(ref,'TargetMode')==='External'&&!attribute(ref,'Type')?.endsWith('/hyperlink')))
    return notSupported('an external resource reference');
  const moved=splitMoves(root);
  foldRowText(root);
  const contents=keepContents(root);
  const fields=keepFieldText(root);
  for (const [tag,label] of Object.entries({altChunk:'embedded alternate content',object:'embedded objects',pict:'legacy drawings',sdt:'content controls',instrText:'advanced fields',fldSimple:'advanced fields'})) {
    if (descendants(root,tag).length) notSupported(label);
  }
  // Two anchors for each of the 100 comments. Changes look back past the anchors beside them.
  if (NOTE_PARTS.some(tag=>descendants(root,tag).length>100)) return notSupported('invalid Word comments');
  const changes=[...descendants(root,'ins'),...descendants(root,'del')];
  for (const change of changes) {
    if (change.parentElement?.localName==='trPr' && change.parentElement.parentElement?.localName==='tr' &&
        change.parentElement.parentElement.parentElement?.localName==='tbl' && !children(change).length) continue;
    if (change.parentElement?.localName==='rPr' && change.parentElement.parentElement?.localName==='pPr' && !children(change).length) continue;
    const expected=change.localName==='ins'?'t':'delText';
    if (change.parentElement?.localName!=='p' || !children(change).length ||
      children(change).some(run=>run.localName!=='r'||children(run).some(part=>!['rPr',expected].includes(part.localName))))
      return notSupported('tracked changes outside supported Word paragraph text');
  }
  // Formatting of an invisible paragraph mark has no text to show or decide.
  const markFormatting=descendants(root,'rPrChange').filter(change=>change.parentElement?.parentElement?.localName==='pPr');
  for (const change of markFormatting) change.remove();
  const formatting=descendants(root,'rPrChange');
  for(const change of formatting) {
    const run=change.parentElement?.parentElement;
    if (change.parentElement?.localName!=='rPr' || run?.localName!=='r' || run.parentElement?.localName!=='p' ||
        children(run).some(n=>!['rPr','t'].includes(n.localName)) || children(change,'rPr').length!==1 ||
        children(change.parentElement,'rPrChange').length!==1)
      return notSupported('nested or non-text formatting revisions');
  }
  if (['tblPrChange','tblGridChange','trPrChange','numberingChange','cellIns','cellDel','cellMerge','customXmlInsRangeStart','customXmlDelRangeStart'].some(tag=>descendants(root,tag).length))
    return notSupported('tracked changes to table layout, merged cells or legacy numbering');
  const sections=descendants(root,'sectPr').filter(part=>part.parentElement?.localName!=='sectPrChange');
  const columns=(part:Element)=>Number(attribute(child(part,'cols'),'num')??1)>1;
  if (sections.some(columns)) return notSupported('a multi-column Word section');
  if (sections.length>100 || sections.some(part=>part.parentElement!==body && (
      part.parentElement?.localName!=='pPr'||part.parentElement.parentElement?.parentElement!==body)))
    return notSupported('nested or excessive Word sections');
  const split=sections.filter(part=>part.parentElement!==body);
  if (split.length && (!child(body,'sectPr') || sections.slice(1).some(part=>
      !['nextPage',undefined].includes(value(part,'type'))||attribute(child(part,'pgNumType'),'start')!==undefined)))
    return notSupported('a continuous or separately numbered Word section');
  const notes=new Map<string,OfficeNote>();
  const commentRelationship=children(relationships,'Relationship').find(ref=>attribute(ref,'Type')?.endsWith('/comments'));
  const commentRanges=new Set(['commentRangeStart','commentRangeEnd'].flatMap(tag=>descendants(root,tag)).map(node=>attribute(node,'id')));
  const paragraphIds=new Map<string,string>();
  if (commentRelationship) {
    const noteXml=await xml(zip,packagePath('word/',attribute(commentRelationship,'Target')??''));
    for (const note of children(noteXml,'comment')) {
      const id=attribute(note,'id');
      if (!id || !/^\d+$/.test(id) || notes.has(id) || notes.size>=100) return notSupported('invalid Word comments');
      if (children(note).some(el=>el.localName!=='p') || children(note,'p').some(p=>children(p).some(el=>!['pPr','r'].includes(el.localName))) ||
          descendants(note,'r').some(run=>children(run).some(el=>!['rPr','t','br','tab','annotationRef'].includes(el.localName))))
        return notSupported('non-text Word comments');
      const body=children(note,'p').map(p=>descendants(p,'r').map(run=>children(run).map(el=>el.localName==='t'?(el.textContent??''):el.localName==='br'?'\n':el.localName==='tab'?'\t':'').join('')).join('')).join('\n');
      const para=attribute(children(note,'p').at(-1)??null,'paraId');
      if (para) {
        if (paragraphIds.has(para)) return notSupported('duplicate Word comment paragraph identifiers');
        paragraphIds.set(para,id);
      }
      notes.set(id,{body,author:attribute(note,'author')??'',date:attribute(note,'date')??''});
    }
  }
  const extended=await xml(zip,'word/commentsExtended.xml',true);
  if (extended) {
    const seen=new Set<string>();
    for (const link of children(extended)) {
      const id=paragraphIds.get(attribute(link,'paraId')??'');
      const parent=attribute(link,'paraIdParent');
      if (link.localName!=='commentEx'||!id||seen.has(id)||(parent&&!paragraphIds.has(parent)))
        return notSupported('invalid Word comment relationships');
      seen.add(id);
      const note=notes.get(id)!;
      if (parent) note.parent=paragraphIds.get(parent);
      note.resolved=['1','true'].includes(attribute(link,'done')??'');
    }
  }
  const defaults=child(child(child(styleXml,'docDefaults'),'rPrDefault'),'rPr');
  const theme=await xml(zip,'word/theme/theme1.xml',true);
  const scheme=theme?descendants(theme,'fontScheme')[0]:null;
  const styles=new Map(children(styleXml,'style').map(style=>[attribute(style,'styleId'),style]));
  const numbering=await xml(zip,'word/numbering.xml',true);
  const warnings=new Set<string>();
  if (contents) warnings.add(CONTENTS_TEXT);
  if (fields) warnings.add(FIELD_TEXT);
  if (placedNotes) warnings.add(placedNotes);
  if (split.length) warnings.add('Section paper sizes and margins are preserved. Pagination may differ from Word.');
  if (formatting.length) warnings.add('Pending Word character formatting can be accepted or rejected.');
  if (moved) warnings.add('A tracked move opens as a separate deletion and insertion. Accept or reject both sides together.');
  if (markFormatting.length) warnings.add('Tracked formatting of paragraph marks changes no visible text and is not kept.');
  if (changes.length) warnings.add('Pending Word text changes remain editable. Imported changes are stored under your account, with source author names and dates retained as supplied by the file.');
  if (notes.size) warnings.add('Word comments will be saved under your account. Original author and date labels are preserved inside the comment text.');
  if (descendants(root,'rPr').some(prop=>children(prop).some(el=>!['rStyle','b','i','u','strike','rFonts','sz','color','shd','vertAlign','highlight','lang','szCs','bCs','iCs','rtl','noProof','webHidden'].includes(el.localName))))
    warnings.add('Some Word text effects are unavailable in the editor and may look different.');
  const chains=new Map<string|undefined,Element[]>();
  const styleChain=(start:string|undefined):Element[]=>{
    const known=chains.get(start);
    if (known) return known;
    let id=start;
    const seen=new Set<string>(),chain:Element[]=[];
    while (id && styles.has(id)) {
      if (seen.has(id) || chain.length>=16) return notSupported('cyclic or deeply nested Word styles');
      seen.add(id);
      const style=styles.get(id)!;
      chain.unshift(style);
      id=value(style,'basedOn');
    }
    chains.set(start,chain);
    return chain;
  };

  const themeFont=(part:string)=>attribute(child(child(scheme??null,part),'latin'),'typeface');
  const themeFonts={major:themeFont('majorFont'),minor:themeFont('minorFont')};
  function runMarks(props:Element[],link?:string) {
    const result=new Map<string,Mark>();
    if (link) result.set('link',schema.mark('link',{href:link}));
    for (const prop of props) {
      for (const [tag,type] of Object.entries({b:'bold',i:'italic',u:'underline',strike:'strike'})) {
        const setting=child(prop,tag);
        if (setting) {
          if (['0','false','none','off'].includes(attribute(setting,'val')??'')) result.delete(type);
          else if (schema.marks[type]) result.set(type,schema.mark(type));
        }
      }
      const fonts=child(prop,'rFonts');
      const themeName=attribute(fonts,'asciiTheme')??attribute(fonts,'hAnsiTheme');
      const family=attribute(fonts,'ascii')??attribute(fonts,'hAnsi')??
        (themeName?themeFonts[themeName.startsWith('major')?'major':'minor']:undefined);
      if (themeName&&!family) warnings.add('A theme font could not be resolved. The default font is used.');
      if (family) warnings.add('Office typefaces are retained by name. Unavailable fonts use local substitutes.');
      if (family) {
        if (fontAllowed(family)) result.set('fontFamily',schema.mark('fontFamily',{family}));
        else warnings.add('An unrecognized font name was replaced with the editor default.');
      }
      const size=numeric(value(prop,'sz'),2);
      if (size!==undefined && size>0) result.set('fontSize',schema.mark('fontSize',{size}));
      const color=value(prop,'color');
      if (color && /^[\da-f]{6}$/i.test(color)) result.set('color',schema.mark('color',{color:'#'+color}));
      else if (color==='auto') result.delete('color');
      const shading=attribute(child(prop,'shd'),'fill');
      if (shading && /^[\da-f]{6}$/i.test(shading)) result.set('highlight',schema.mark('highlight',{color:'#'+shading}));
      else if (shading==='auto') result.delete('highlight');
      const vertical=value(prop,'vertAlign');
      if (vertical) for (const type of ['superscript','subscript']) result.delete(type);
      if (vertical==='superscript'||vertical==='subscript') result.set(vertical,schema.mark(vertical));
      if (child(prop,'highlight')) warnings.add('Word highlight colors are not kept.');
    }
    return [...result.values()];
  }

  const isHidden=(sources:(Element|null)[])=>{
    const setting=sources.map(source=>child(source,'vanish')).filter(Boolean).at(-1);
    return !!setting && !['0','false','off'].includes(attribute(setting,'val')??'');
  };
  /** Import would show text that Word hides. */
  function refuseHidden(run:Element,styled:Element[]) {
    const shown=children(run).some(part=>['t','delText'].includes(part.localName)?!!part.textContent:!['rPr','lastRenderedPageBreak','commentReference','annotationRef','fldChar','instrText'].includes(part.localName));
    if (shown && isHidden([defaults,...styled.map(style=>child(style,'rPr')),...styleChain(value(child(run,'rPr'),'rStyle')).map(style=>child(style,'rPr')),child(run,'rPr')]))
      notSupported('hidden text');
  }
  const numberingOf=wordNumbering(numbering,warnings);
  /** Read the numbering that applies directly or through the paragraph style. */
  function listOf(props:Element|null,count=true):WordList|null {
    const chain=styleChain(value(props,'pStyle')??'Normal').map(style=>child(style,'pPr'));
    const sources=[...chain,props].map(prop=>child(prop,'numPr')).filter(Boolean) as Element[];
    const id=sources.map(num=>value(num,'numId')).filter(Boolean).at(-1);
    const level=sources.map(num=>value(num,'ilvl')).filter(Boolean).at(-1);
    const heading=([...chain,props].map(prop=>value(prop,'outlineLvl')).filter(Boolean).at(-1)??'9')!=='9';
    return id && id!=='0' ? numberingOf(id,level,count,heading ? child(props,'numPr') ? 'paragraph' : 'style' : undefined) : null;
  }
  function paragraphAttributes(props:Element|null,list:WordList|null) {
    const styleId=value(props,'pStyle');
    const chain=styleChain(styleId??'Normal');
    // Documents writes a style of its own for text formatting that a tracked paragraph style supplies.
    const generated=/^FuzzyPeanut text \d+$/.test(value(chain.at(-1)??null,'name')??'');
    const styleName=editorStyle(value(chain.at(generated?-2:-1)??null,'name')??styleId??'Normal');
    if (styleId && !generated && styleName==='normal' && !/^normal$|^defaultparagraphfont$|^listparagraph$/i.test(styleId))
      warnings.add('Custom paragraph styles were imported as editable formatting; their style names are not retained.');
    const attrs:Record<string,unknown>={style:styleName,align:null,indent:0,firstIndent:0,rightIndent:0,lineHeight:null,spaceBefore:null,spaceAfter:null};
    let left:number|undefined;
    for (const prop of [...chain.map(style=>child(style,'pPr')),props]) {
      const fill=attribute(child(prop,'shd'),'fill');
      if (['pBdr','tabs','framePr'].some(tag=>child(prop,tag)) || (fill && fill!=='auto'))
        warnings.add('Paragraph borders, shading, tab stops and text frames are not kept.');
      if (prop===props && list?.indent!==undefined) left=list.indent;
      const align=value(prop,'jc');
      const known=align && ({left:'left',start:'left',center:'center',right:'right',end:'right',both:'justify'} as Record<string,string>)[align];
      if (known) attrs.align=known==='left'?null:known;
      const indentation=child(prop,'ind');
      left=numeric(attribute(indentation,'left')??attribute(indentation,'start'),20)??left;
      const right=numeric(attribute(indentation,'right')??attribute(indentation,'end'),20);
      const first=numeric(attribute(indentation,'firstLine'),20);
      const hanging=numeric(attribute(indentation,'hanging'),20);
      if (right!==undefined) attrs.rightIndent=right;
      if (first!==undefined||hanging!==undefined) attrs.firstIndent=hanging!==undefined?-hanging:first;
      const spacing=child(prop,'spacing');
      for (const [key,source] of [['spaceBefore','before'],['spaceAfter','after']] as const) {
        const number=numeric(attribute(spacing,source),20);
        if (number!==undefined) attrs[key]=number;
      }
      const line=numeric(attribute(spacing,'line'),240);
      if (line && (!attribute(spacing,'lineRule')||attribute(spacing,'lineRule')==='auto')) attrs.lineHeight=line;
      else if (line) warnings.add('An exact Word line height was converted to the default line height.');
    }
    // Text left of its place in the editor's list would lie on the marker.
    if (left!==undefined) attrs.indent=list?Math.max(0,left-LIST_STEP*(list.level+1)):left;
    // The hanging part of a list paragraph holds its marker, which the editor places itself.
    if (list && Number(attrs.firstIndent)<0) attrs.firstIndent=0;
    const def=styleDef(styleName);
    if (attrs.spaceBefore===def.spaceBefore) attrs.spaceBefore=null;
    if (attrs.spaceAfter===def.spaceAfter) attrs.spaceAfter=null;
    return {attrs,chain,styleId,styleName};
  }
  const membership=(list:WordList|null):ListMembership|null=>list&&{type:list.type,listStyle:list.listStyle,order:list.order};
  /** The text formatting of a paragraph style, without what the editor's own style supplies. */
  const styleMarks=(chain:Element[],styleName:string)=>withoutStyleMarks(runMarks([defaults,...chain.map(style=>child(style,'rPr'))].filter((p):p is Element=>!!p)),styleName)
    .map(mark=>mark.toJSON()).sort((a,b)=>a.type<b.type?-1:1);
  function paragraphChange(props:Element|null,now:ReturnType<typeof paragraphAttributes>,list:WordList|null) {
    const records=children(props,'pPrChange');
    if (!records.length) return null;
    const {attrs}=now;
    const old=child(records[0],'pPr');
    if (records.length>1) return notSupported('conflicting Word paragraph formatting changes');
    const oldList=listOf(old,false);
    const was=paragraphAttributes(old,oldList);
    const before=was.attrs;
    // The paragraph decision holds the text formatting of both styles, so rejecting it can restore the text.
    const text:StyleText={before:styleMarks(was.chain,was.styleName),after:styleMarks(now.chain,now.styleName)};
    const restyled=JSON.stringify(text.before)!==JSON.stringify(text.after);
    const moved=oldList?.key!==list?.key||oldList?.level!==list?.level;
    if (moved && (oldList?.level||list?.level)) return notSupported('a tracked change of a nested Word list level');
    const visible=moved || restyled || PARAGRAPH_PROPERTIES.some(key=>before[key]!==attrs[key]);
    if (!sameProperties(old,props,PARAGRAPH_PARTS)) {
      if (!visible) return notSupported('a tracked change to Word paragraph settings the editor cannot show');
      warnings.add('Some tracked Word paragraph settings have no equivalent in the editor. Only the visible formatting can be rejected.');
    }
    if (!visible) {
      if ((was.styleId??'Normal')!==(now.styleId??'Normal')) warnings.add('A tracked change between paragraph styles that look the same in the editor is not kept.');
      return null;
    }
    warnings.add('Pending Word paragraph formatting can be accepted or rejected.');
    return sourceChange('formatting',attribute(records[0],'author'),attribute(records[0],'date'),{...before,...(moved&&{list:membership(oldList)}),...(restyled&&{text})}).attrs;
  }

  let cellShade:string|null=null;
  async function paragraph(element:Element,list:WordList|null):Promise<PMNode[]> {
    await budget.pause();
    const props=child(element,'pPr');
    const now=paragraphAttributes(props,list);
    const {attrs,chain,styleName}=now;
    const fill=[...chain.map(style=>child(style,'pPr')),props].map(prop=>attribute(child(prop,'shd'),'fill')).filter(Boolean).at(-1)??'';
    const paragraphShade=/^[\da-f]{6}$/i.test(fill)?'#'+fill:null;
    const result:PMNode[]=[];
    let inline:PMNode[]=[];
    const change=paragraphChange(props,now,list);
    const styleText=change?.before?.text as StyleText|undefined;
    const flush=()=>{result.push(schema.node('paragraph',{...attrs,formatChange:change},inline));inline=[];};
    let lastReview:Mark|undefined;
    if (child(props,'pageBreakBefore') && !['0','false','off'].includes(value(props,'pageBreakBefore')??'')) result.push(schema.node('page_break'));
    function marksOf(run:Element,prop:Element|null,link?:string) {
      const character=styleChain(value(child(run,'rPr'),'rStyle')).map(style=>child(style,'rPr'));
      const own=[...character,prop].filter((p):p is Element=>!!p);
      const all=runMarks([defaults,...chain.map(style=>child(style,'rPr')),...own].filter((p):p is Element=>!!p),link);
      const result=withoutStyleMarks(all,styleName);
      const types=own.flatMap(source=>children(source)).flatMap(setting=>OWN_FORMATS[setting.localName]??[]);
      if (styleText && repeatsStyle(types,result.map(mark=>mark.toJSON()),styleText,styleName,change!.before.style))
        warnings.add('Some text sets formatting that its new paragraph style also has. Rejecting the style changes that formatting too.');
      return readableMarks(result,all.some(mark=>mark.type.name==='color'),styleName,cellShade,paragraphShade);
    }
    async function appendRun(run:Element,link?:string,review?:Mark) {
      await budget.pause();
      budget.produce(byteLength(run.textContent??'')+byteLength(link??''));
      refuseHidden(run,chain);
      const prop=child(run,'rPr');
      const format=child(prop,'rPrChange');
      if (format) {
        if (styleText) warnings.add(RESTYLED_FORMATTING);
        const old=child(format,'rPr')!;
        if (children(old).some(n=>!['b','i','u','strike','rFonts','sz','color','shd','vertAlign','lang','szCs','bCs','iCs'].includes(n.localName)))
          return notSupported('unavailable previous run formatting');
        const before=Mark.setFrom(marksOf(run,old)).map(m=>m.toJSON());
        review=sourceChange('formatting',attribute(format,'author'),attribute(format,'date'),before);
        const earlier=child(child(precedingContent(run),'rPr'),'rPrChange');
        if (lastReview && sameOrigin(earlier,format) && JSON.stringify(lastReview.attrs.before)===JSON.stringify(before)) review=lastReview;
        lastReview=review;
      }
      if (value(prop,'rStyle') && !child(run,'commentReference')) warnings.add('Custom character styles were imported as editable formatting; their style names are not retained.');
      const marks=marksOf(run,prop,link);
      for (const part of children(run)) {
        if (review) {
          if (part.localName==='t'||part.localName==='delText') {
            if(part.textContent) inline.push(schema.text(part.textContent,review.addToSet(marks)));
          }
          continue;
        }
        switch (part.localName) {
          case 'rPr': case 'lastRenderedPageBreak': break;
          case 'commentReference': {
            const id=attribute(part,'id')??'';
            if(!notes.has(id)) return notSupported('a missing Word comment');
            // Writer has comments without a range.
            if(!commentRanges.has(id)) inline.push(...commentPoint(id));
            break;
          }
          case 't': if (part.textContent) inline.push(schema.text(part.textContent,marks)); break;
          case 'tab': inline.push(schema.text('\t',marks)); break;
          case 'noBreakHyphen': inline.push(schema.text('\u2011',marks)); break;
          case 'softHyphen': inline.push(schema.text('\u00ad',marks)); break;
          case 'sym': {
            const text=symbolText(part);
            if (!text) return notSupported('a symbol from a special font');
            warnings.add('Symbols from special fonts were replaced with similar characters.');
            inline.push(schema.text(text,marks));
            break;
          }
          case 'br':
            if (attribute(part,'type')==='page') { if (inline.length) flush(); result.push(schema.node('page_break')); }
            else if (!attribute(part,'type')||attribute(part,'type')==='textWrapping') inline.push(schema.node('hard_break'));
            else notSupported('a column break');
            break;
          case 'cr': inline.push(schema.node('hard_break')); break;
          case 'drawing': {
            const image=descendants(part,'blip')[0];
            const relation=relationshipsById.get(attribute(image,'embed'));
            if (!relation || attribute(image,'link') || attribute(relation,'TargetMode')==='External' || !attribute(relation,'Type')?.endsWith('/image'))
              return notSupported('a linked or unsupported drawing');
            // Importing the whole image would show what the author cropped away.
            if ([...descendants(part,'srcRect').map(rect=>({rect,inward:1})),...descendants(part,'fillRect').map(rect=>({rect,inward:-1}))].some(({rect,inward})=>['l','t','r','b'].some(side=>{
              // In thousandths of a percent. Up to half a percent is rounding. An outward offset adds a margin.
              const offset=attribute(rect,side)??'0';
              return !(parseFloat(offset)*(offset.endsWith('%')?1000:1)*inward<=500);
            })) ||
                descendants(part,'custGeom').length || descendants(part,'prstGeom').some(shape=>attribute(shape,'prst')!=='rect')) return notSupported('a cropped image');
            if (descendants(part,'xfrm').some(place=>['rot','flipH','flipV'].some(key=>!['0','false',undefined].includes(attribute(place,key))))) warnings.add('Image rotation is not kept.');
            const anchor=child(part,'anchor');
            let wrap='inline';
            if (anchor) {
              const align=child(child(anchor,'positionH'),'align')?.textContent;
              const vertical=child(anchor,'positionV');
              const centered=align==='center' && !!child(anchor,'wrapTopAndBottom');
              if ((!centered && (!child(anchor,'wrapSquare') || !['left','right'].includes(align??''))) ||
                  !['column','margin'].includes(attribute(child(anchor,'positionH'),'relativeFrom')??'') ||
                  attribute(vertical,'relativeFrom')!=='paragraph' || child(vertical,'posOffset')?.textContent!=='0' ||
                  ['1','true'].includes(attribute(anchor,'behindDoc')??'')) return notSupported('a positioned floating drawing');
              wrap=centered?'block':align!;
              warnings.add('Floating images use paragraph alignment. Text wrapping distances may differ.');
            }
            const extent=descendants(part,'extent')[0];
            inline.push(await imageNode(zip,imageBudget,warnings,packagePath('word/',attribute(relation,'Target')??''),{
              wrap,alt:attribute(descendants(part,'docPr')[0],'descr'),
              width:numeric(attribute(extent,'cx'),9525),height:numeric(attribute(extent,'cy'),9525),
            }));
            break;
          }
          default: return notSupported(`unsupported Word run content (${part.localName})`);
        }
      }
    }
    for (const node of children(element)) {
      if (node.localName==='commentRangeStart'||node.localName==='commentRangeEnd') {
        const id=attribute(node,'id')??'';
        if (!notes.has(id)) return notSupported('a missing Word comment');
        inline.push(commentMarker(node.localName==='commentRangeStart'?'start':'end',id));
      } else if (node.localName==='ins'||node.localName==='del') {
        const review=lastReview && sameOrigin(precedingContent(node),node)?lastReview:
          sourceChange(node.localName==='ins'?'insertion':'deletion',attribute(node,'author'),attribute(node,'date'));
        lastReview=review;
        for(const run of children(node,'r')) await appendRun(run,undefined,review);
      } else if (node.localName==='r') await appendRun(node);
      else if (node.localName==='hyperlink') {
        const link=relationshipsById.get(attribute(node,'id'));
        const internal=!attribute(node,'id') && !!attribute(node,'anchor');
        if (internal) warnings.add(INTERNAL_LINK);
        else if (attribute(node,'anchor')) warnings.add('Links keep the address of a page but not the position within it.');
        if (!internal && (!link || !attribute(link,'Type')?.endsWith('/hyperlink'))) return notSupported('an internal bookmark hyperlink');
        for (const run of children(node)) {
          if (run.localName!=='r') return notSupported('unsupported hyperlink content');
          await appendRun(run,internal?undefined:safeLink(attribute(link??null,'Target')??''));
        }
      } else if (!['pPr','bookmarkStart','bookmarkEnd','proofErr'].includes(node.localName)) return notSupported(`unsupported Word paragraph content (${node.localName})`);
    }
    if (inline.length || !result.length) flush();
    const boundaries=children(child(props,'rPr')).filter(n=>['ins','del'].includes(n.localName));
    if (boundaries.length) {
      if (boundaries.length!==1||result.length!==1||child(props,'sectPr'))
        return notSupported('an overlapping Word paragraph revision');
      const boundary=boundaries[0];
      const change=sourceChange(boundary.localName==='ins'?'insertion':'deletion',attribute(boundary,'author'),attribute(boundary,'date'));
      result[0]=result[0].type.create({...result[0].attrs,breakChange:change.attrs},result[0].content);
    }
    return result;
  }

  async function blocks(elements:Element[]):Promise<PMNode[]> {
    const output:PMNode[]=[];
    const lists=listBuilder();
    const flush=()=>{output.push(...lists.flush());};
    for (const element of elements) {
      if (element.localName==='p') {
        const list=listOf(child(element,'pPr'));
        const content=await paragraph(element,list);
        const boundary=child(child(element,'pPr'),'sectPr');
        if (boundary) {
          // Writer puts the boundary on the last list item, so the list ends with its section.
          if (list) {
            if (content.some(node=>node.type.name!=='paragraph')) return notSupported('page breaks within Word lists');
            output.push(...lists.add(list,content));
          }
          flush();
          if (!list && children(element).some(item=>item.localName!=='pPr')) output.push(...content);
          const next=sections[sections.indexOf(boundary)+1];
          output.push(schema.node('page_break',{section:sectionPage(next),formatChange:pageChange(next)}));
          continue;
        }
        if (list) {
          if (content.some(node=>node.type.name!=='paragraph')) return notSupported('page breaks within Word lists');
          output.push(...lists.add(list,content));
        } else {flush();output.push(...content);}
      } else if (element.localName==='tbl') {
        flush();
        const rows:PMNode[][]=[];
        const revisions:(Mark|null)[]=[];
        const merges=new Map<number,{row:number;index:number}>();
        const unknown=(node:Element,known:string[])=>children(node).some(el=>![...known,'bookmarkStart','bookmarkEnd','proofErr','permStart','permEnd'].includes(el.localName));
        if (unknown(element,['tblPr','tblGrid','tr'])) return notSupported('unsupported Word table content');
        for (const row of children(element,'tr')) {
          if (unknown(row,['tblPrEx','trPr','tc'])) return notSupported('unsupported Word table content');
          const props=children(row,'trPr');
          if (props.some(prop=>child(prop,'hidden') && !['0','false','off'].includes(value(prop,'hidden')??''))) return notSupported('hidden table rows');
          const revisionsHere=props.flatMap(pr=>children(pr).filter(el=>['ins','del'].includes(el.localName)));
          if (revisionsHere.length>1) return notSupported('conflicting table row changes');
          const change=revisionsHere[0];
          revisions.push(change?sourceChange(change.localName==='ins'?'insertion':'deletion',
            attribute(change,'author'),attribute(change,'date')):null);
          const continued=new Set<number>();
          let col=0;
          const cells:PMNode[]=[];
          for (const cell of children(row,'tc')) {
            const props=child(cell,'tcPr');
            if (child(props,'hMerge')) return notSupported('legacy horizontal Word merges');
            if (col>=100) return notSupported('an invalid Word table span');
            const background=shadeOf(props), outer=cellShade;
            cellShade=background??outer;
            const content=await blocks(children(cell).filter(el=>el.localName!=='tcPr'));
            cellShade=outer;
            const tracked=child(props,'tcPrChange');
            const old=child(tracked,'tcPr');
            if (tracked && (!sameProperties(old,props,['shd','tcW']) || shadeOf(old)===background))
              return notSupported('a tracked change to Word cell layout');
            const change=tracked?sourceChange('formatting',attribute(tracked,'author'),attribute(tracked,'date'),{background:shadeOf(old)}).attrs:null;
            const colspan=numeric(value(props,'gridSpan'))??1;
            if (!Number.isInteger(colspan)||colspan<1 || colspan>100) return notSupported('an invalid Word table span');
            const start=col;
            col+=colspan;
            const merge=child(props,'vMerge');
            if (merge) {
              continued.add(start);
              const mode=attribute(merge,'val')??'continue';
              if (mode==='restart') merges.set(start,{row:rows.length,index:cells.length});
              else {
                const owner=merges.get(start);
                if (!owner || mode!=='continue' || content.some(n=>n.type.name!=='paragraph'||n.content.size))
                  return notSupported('a broken Word merge or hidden cell content');
                const cell=rows[owner.row][owner.index];
                if (cell.attrs.colspan!==colspan || cell.attrs.rowspan>=50) return notSupported('an inconsistent or excessive merge');
                rows[owner.row][owner.index]=cell.type.create({...cell.attrs,rowspan:cell.attrs.rowspan+1},cell.content);
                continue;
              }
            }
            cells.push(schema.node(child(child(row,'trPr'),'tblHeader')?'table_header':'table_cell',{
              colspan,background,formatChange:change,
            },content.length?content:[schema.node('paragraph')]));
          }
          for (const start of merges.keys()) if (!continued.has(start)) merges.delete(start);
          if (!col) return notSupported('an empty Word table row');
          rows.push(cells);
        }
        if (!rows.length) return notSupported('an empty Word table');
        if (revisions.some(Boolean) && (rows.some(row=>row.some(cell=>cell.attrs.rowspan>1))))
          return notSupported('tracked table rows with vertical merges');
        const table=schema.node('table',null,rows.map((row,index)=>schema.node('table_row',{rowChange:revisions[index]?.attrs??null},row)));
        grid(table);
        output.push(table);
        warnings.add('Word table widths and pagination may be adjusted to the editor layout.');
      } else if (element.localName!=='sectPr') return notSupported(`unsupported Word body content (${element.localName})`);
    }
    flush();
    return output;
  }

  function shadeOf(props:Element|null) {
    const fill=attribute(child(props,'shd'),'fill');
    return fill&&/^[a-f\d]{6}$/i.test(fill)?'#'+fill.toLowerCase():null;
  }
  function pageChange(section:Element|null) {
    const tracked=child(section,'sectPrChange');
    if (!tracked) return null;
    const old=child(tracked,'sectPr');
    const page=sectionPage(old), current=sectionPage(section);
    if (!sameProperties(old,section,[...PAGE_PARTS,'headerReference','footerReference']) || JSON.stringify(page)===JSON.stringify(current))
      return notSupported('a tracked change to Word section settings other than paper size and margins');
    warnings.add('Pending Word page setup can be accepted or rejected.');
    return sourceChange('formatting',attribute(tracked,'author'),attribute(tracked,'date'),{page}).attrs;
  }
  function sectionPage(section:Element|null) {
    const size=child(section,'pgSz'),margins=child(section,'pgMar');
    return size?resolvePage(numeric(attribute(size,'w'),20)??612,numeric(attribute(size,'h'),20)??792,{
      top:numeric(attribute(margins,'top'),20)??72,right:numeric(attribute(margins,'right'),20)??72,
      bottom:numeric(attribute(margins,'bottom'),20)??72,left:numeric(attribute(margins,'left'),20)??72,
    }):DEFAULT_PAGE;
  }
  const section=sections[0]??null;
  const margins=child(section,'pgMar');
  const page=sectionPage(sections[0]??null);
  const headerFooter=structuredClone(DEFAULT_HEADER_FOOTER);
  headerFooter.startNumber=numeric(attribute(child(section,'pgNumType'),'start'))??1;
  headerFooter.headerMargin=numeric(attribute(margins,'header'),20)??36;
  headerFooter.footerMargin=numeric(attribute(margins,'footer'),20)??36;
  const evenSetting=child(await xml(zip,'word/settings.xml',true),'evenAndOddHeaders');
  const evenPages=!!evenSetting&&!['0','false','off'].includes(attribute(evenSetting,'val')??'');
  const readParts=new Map<string,HeaderFooterContent>();
  async function readSlots(reference:Element,type:'header'|'footer'):Promise<HeaderFooterContent> {
    const known=readParts.get(attribute(reference,'id')??'');
    if (known) return known;
    const ref=relationshipsById.get(attribute(reference,'id'));
    if (!ref || attribute(ref,'TargetMode')==='External' || !attribute(ref,'Type')?.endsWith('/'+type)) return notSupported('an external header or footer');
    const part=(await xml(zip,packagePath('word/',attribute(ref,'Target')??'')))!;
    const slots:HeaderFooterContent={left:'',center:'',right:''};
    const order=['left','center','right'] as const;
    const unwrap=(node:Element):Element[]=>children(node).flatMap(el=>el.localName==='sdt'?unwrap(child(el,'sdtContent')!):[el]);
    const token=(source:string)=>{
      const field=source.trim().split(/\s+/)[0]?.toUpperCase();
      return field==='PAGE'?'{page}':field==='NUMPAGES'?'{pages}':notSupported('an unsupported Word header or footer field');
    };
    for (const paragraph of unwrap(part)) {
      if (paragraph.localName!=='p') return notSupported('a table or object in a Word header or footer');
      const align=value(child(paragraph,'pPr'),'jc');
      const styled=styleChain(value(child(paragraph,'pPr'),'pStyle')??'Normal');
      let slot=align==='center'?1:align==='right'||align==='end'?2:0;
      const texts=['','',''];
      let field:{code:string;result:boolean}|undefined;
      for (const run of unwrap(paragraph)) {
        if (['pPr','bookmarkStart','bookmarkEnd','proofErr'].includes(run.localName)) continue;
        if (run.localName==='fldSimple') {texts[slot]+=token(attribute(run,'instr')??'');continue;}
        if (run.localName!=='r') return notSupported('a complex Word header or footer');
        refuseHidden(run,styled);
        if (children(child(run,'rPr')).some(el=>!['noProof','lang','rStyle'].includes(el.localName))) warnings.add('Header and footer text formatting is not kept.');
        for (const item of children(run)) {
          if (['rPr','lastRenderedPageBreak'].includes(item.localName)) continue;
          if (item.localName==='fldChar') {
            const kind=attribute(item,'fldCharType');
            if (kind==='begin' && !field) field={code:'',result:false};
            else if (kind==='separate' && field) field.result=true;
            else if (kind==='end' && field) {texts[slot]+=token(field.code);field=undefined;}
            else return notSupported('an unsupported Word header or footer field');
          } else if (item.localName==='instrText' && field) field.code+=item.textContent;
          else if (field) {if (!field.result) return notSupported('an unsupported Word header or footer field');}
          else if (item.localName==='t') texts[slot]+=item.textContent;
          // Word aligns the center and right parts of a header with tabs.
          else if (item.localName==='tab' && slot<2 && (!align||align==='left'||align==='start')) slot++;
          else return notSupported('a complex Word header or footer');
        }
      }
      if (field) return notSupported('an unsupported Word header or footer field');
      texts.forEach((text,index)=>{
        if (slots[order[index]] && text) return notSupported('a multi-line Word header or footer');
        slots[order[index]]+=text;
      });
    }
    readParts.set(attribute(reference,'id')??'',slots);
    return slots;
  }
  for (const [index,part] of sections.entries()) {
    const first=!!child(part,'titlePg')&&!['0','false','off'].includes(value(part,'titlePg')??'');
    if (index===0) headerFooter.differentFirstPage=first;
    for (const type of ['header','footer'] as const) for (const reference of children(part,type+'Reference')) {
      const side=attribute(reference,'type');
      if (side==='even' && !evenPages) continue;
      if (side==='first' && !first) continue;
      if (!['first','default'].includes(side??'')) return notSupported('different even-page headers or footers');
      const slots=await readSlots(reference,type);
      const key=side==='first'?(type==='header'?'firstHeader':'firstFooter'):type;
      if (index===0) headerFooter[key]=slots;
      else if (side==='first' || JSON.stringify(headerFooter[key])!==JSON.stringify(slots)) return notSupported('headers or footers that differ between Word sections');
    }
    // Later sections share the document header. A separate first page would replace it there.
    if (index>0 && first) return notSupported('headers or footers that differ between Word sections');
  }
  const parsed=docFromJSON(documentContent(checkBreaks(await blocks(children(body))),page,headerFooter,pageChange(section)));
  return {title:filename.replace(/\.docx$/i,''),...readNotes(parsed,notes),warnings:[...warnings]};
}

function twips(value:number) {return Math.round(value*20);}
function color(raw:string) {
  if (/^#[\da-f]{6}$/i.test(raw)) return raw.slice(1);
  if (/^#[\da-f]{3}$/i.test(raw)) return [...raw.slice(1)].map(n=>n+n).join('');
  return notSupported('a color outside the DOCX hexadecimal palette');
}

async function writeDocx({doc,comments}:ExportInput) {
  const renderText=reviewRenderer(true);
  doc=markNotes(doc,comments);
  const zip=new JSZip();
  const refs:string[]=[];
  const rel=(type:string,target:string,external=false)=>{
    const id='rId'+(refs.length+1);
    refs.push(`<Relationship Id="${id}" Type="${relation}/${type}" Target="${escape(target)}"${external?' TargetMode="External"':''}/>`);
    return id;
  };
  rel('styles','styles.xml');
  rel('numbering','numbering.xml');
  let images=0;
  const lists:string[]=[];
  let changeNumber=0;
  function inline(node:PMNode):string {
    const point=marker(node);
    if (point) {
      const index=Number(point.id);
      const first=comments.length+comments.slice(0,index).reduce((n,c)=>n+c.replies.length,0);
      const ids=[index,...comments[index].replies.map((_,i)=>first+i)];
      return point.edge==='start'?ids.map(id=>'<w:commentRangeStart w:id="'+id+'"/>').join(''):
        ids.reverse().map(id=>'<w:commentRangeEnd w:id="'+id+'"/><w:r><w:commentReference w:id="'+id+'"/></w:r>').join('');
    }
    if (node.type.name==='hard_break') return '<w:r><w:br/></w:r>';
    if (node.type.name==='image') {
      const id=++images;
      const {path}=exportImage(zip,'word/media',id,node);
      const ref=rel('image',path.slice(5));
      const cx=Math.round((node.attrs.width??96)*9525),cy=Math.round((node.attrs.height??96)*9525);
      const label=escape(node.attrs.alt);
      const floating=node.attrs.wrap!=='inline';
      const centered=node.attrs.wrap==='block';
      const start=floating?`<wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${id}" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="0"><wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:align>${centered?'center':node.attrs.wrap}</wp:align></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>`:'<wp:inline>';
      return `<w:r><w:drawing>${start}<wp:extent cx="${cx}" cy="${cy}"/>${centered?'<wp:wrapTopAndBottom/>':floating?'<wp:wrapSquare wrapText="bothSides"/>':''}<wp:docPr id="${id}" name="Image ${id}" descr="${label}"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="Image ${id}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${ref}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic>${floating?'</wp:anchor>':'</wp:inline>'}</w:drawing></w:r>`;
    }
    if (!node.isText) return notSupported(`unsupported editor inline content (${node.type.name})`);
    const review=node.marks.find(mark=>mark.type===schema.marks.reviewChange);
    const current=properties(node.marks);
    const link=current.link;
    let props=current.props;
    if (review?.attrs.kind==='formatting') {
      if (!review.attrs.before) return notSupported('a formatting change without its previous style');
      const old=properties(review.attrs.before.map((item:unknown)=>schema.markFromJSON(item)));
      props+='<w:rPrChange '+identity(review)+'><w:rPr>'+old.props+'</w:rPr></w:rPrChange>';
    }
    const textTag=review?.attrs.kind==='deletion'?'delText':'t';
    const text=node.text!.split('\t').map(t=>'<w:'+textTag+' xml:space="preserve">'+escape(t)+'</w:'+textTag+'>').join('<w:tab/>');
    const run='<w:r>'+(props?'<w:rPr>'+props+'</w:rPr>':'')+text+'</w:r>';
    return link?`<w:hyperlink r:id="${link}">${run}</w:hyperlink>`:run;
  }
  const OFF:Record<string,string>={bold:'<w:b w:val="0"/>',italic:'<w:i w:val="0"/>',underline:'<w:u w:val="none"/>',strike:'<w:strike w:val="0"/>',
    highlight:'<w:shd w:val="clear" w:color="auto" w:fill="auto"/>',superscript:'<w:vertAlign w:val="baseline"/>',subscript:'<w:vertAlign w:val="baseline"/>'};
  /** The paragraph style that supplies text formatting while its change is pending. */
  let styled:{style:string;after:StyleText['after']}|null=null;
  const textStyles=new Map<string,{id:string;base:string;formats:StyleText['after']}>();
  function textStyle(base:string,formats:StyleText['after']|undefined) {
    if (!formats?.length) return wordStyle(base);
    const key=JSON.stringify([base,formats]);
    if (!textStyles.has(key)) textStyles.set(key,{id:'FPText'+(textStyles.size+1),base,formats});
    return textStyles.get(key)!.id;
  }
  const toMarks=(formats:StyleText['after'])=>formats.map(format=>schema.markFromJSON(format));
  function properties(marks:readonly Mark[]) {
    let props='',link:string|undefined;
    if (styled) {
      // Word restores the old look only if the text leaves the style's part of it to the style.
      const {set,off}=ownFormatting(marks.map(mark=>mark.toJSON()),styled.after,styled.style);
      const lifted=off.filter(type=>type!=='subscript'&&type!=='superscript'||!set.some(format=>/script$/.test(format.type)));
      props=lifted.map(type=>OFF[type]).join('');
      marks=[...marks.filter(mark=>['link','reviewChange'].includes(mark.type.name)),...toMarks(set)];
    }
    for (const mark of marks) {
      const name=mark.type.name;
      if (name==='reviewChange') continue;
      if (name==='link') link=rel('hyperlink',safeLink(mark.attrs.href),true);
      else if (name==='bold') props+='<w:b/>';
      else if (name==='italic') props+='<w:i/>';
      else if (name==='underline') props+='<w:u w:val="single"/>';
      else if (name==='strike') props+='<w:strike/>';
      else if (name==='fontFamily') props+=`<w:rFonts w:ascii="${escape(mark.attrs.family)}" w:hAnsi="${escape(mark.attrs.family)}"/>`;
      else if (name==='fontSize') props+=`<w:sz w:val="${Math.round(mark.attrs.size*2)}"/>`;
      else if (name==='color') props+=`<w:color w:val="${color(mark.attrs.color)}"/>`;
      else if (name==='highlight') props+=`<w:shd w:val="clear" w:fill="${color(mark.attrs.color)}"/>`;
      else if (name==='subscript'||name==='superscript') props+=`<w:vertAlign w:val="${name}"/>`;
      else return notSupported(`unsupported editor marking (${name})`);
    }
    return {props,link};
  }
  function identity(review:Mark) {
    const date=dateOf(review);
    return 'w:id="'+(++changeNumber)+'" w:author="'+escape(authorOf(review))+'"'+(date?' w:date="'+date+'"':'');
  }
  function revision(review: Mark, run: string) {
    if (review.attrs.kind==='formatting') return run;
    const tag=review.attrs.kind==='deletion'?'del':'ins';
    const date=dateOf(review);
    return '<w:'+tag+' w:id="'+(++changeNumber)+'" w:author="'+escape(authorOf(review))+'"'+(date?' w:date="'+date+'"':'')+'>'+run+'</w:'+tag+'>';
  }
  function paragraphProperties(a:Record<string,any>,list?:{id:number;level:number},formats?:StyleText['after']) {
    const align=a.align?`<w:jc w:val="${a.align==='justify'?'both':escape(a.align)}"/>`:'';
    const spacing=`<w:spacing${a.spaceBefore!=null?` w:before="${twips(a.spaceBefore)}"`:''}${a.spaceAfter!=null?` w:after="${twips(a.spaceAfter)}"`:''}${a.lineHeight?` w:line="${Math.round(a.lineHeight*240)}" w:lineRule="auto"`:''}/>`;
    const left=a.indent+(list?LIST_STEP*(list.level+1):0);
    const first=list&&!a.firstIndent?-LIST_STEP/2:a.firstIndent;
    const ind=`<w:ind w:left="${twips(left)}" w:right="${twips(a.rightIndent)}" ${first<0?`w:hanging="${twips(-first)}"`:`w:firstLine="${twips(first)}"`}/>`;
    return `<w:pStyle w:val="${textStyle(a.style,formats)}"/>${list?`<w:numPr><w:ilvl w:val="${list.level}"/><w:numId w:val="${list.id}"/></w:numPr>`:''}${spacing}${ind}${align}`;
  }
  function listDefinition(list:ListMembership,level:number) {
    const id=lists.length+1;
    lists.push(wordList(id,list,level));
    return id;
  }
  const changed=(mark:unknown)=>identity(schema.marks.reviewChange.create(mark as Record<string,unknown>));
  function requirePrior(change:{before?:unknown}):Record<string,any> {
    return change.before as Record<string,any>|null??notSupported('a formatting change without its previous state');
  }
  function blocks(node:PMNode,list?:{id:number;level:number}):string {
    if (node.type.name==='paragraph') {
      const a=node.attrs;
      let boundary='';
      if (a.breakChange) {
        const mark=schema.marks.reviewChange.create(a.breakChange);
        const tag=mark.attrs.kind==='insertion'?'ins':'del';
        boundary='<w:rPr><w:'+tag+' '+identity(mark)+'/></w:rPr>';
      }
      let previous='';
      const styleText=a.formatChange?.before?.text as StyleText|undefined;
      if (a.formatChange) {
        const {list:old,text:_text,...before}=requirePrior(a.formatChange);
        const was=old===undefined?list:old===null?undefined:{id:listDefinition(old,0),level:0};
        previous='<w:pPrChange '+changed(a.formatChange)+'><w:pPr>'+paragraphProperties(before,was,styleText?.before)+'</w:pPr></w:pPrChange>';
      }
      styled=styleText?{style:a.style,after:styleText.after}:null;
      const content=renderText(node,inline,revision);
      styled=null;
      return `<w:p><w:pPr>${paragraphProperties(a,list,styleText?.after)}${boundary}${previous}</w:pPr>${content}</w:p>`;
    }
    if (node.type.name==='page_break') return '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';
    if (node.type.name==='bullet_list'||node.type.name==='ordered_list') {
      const level=list?list.level+1:0;
      if (level>8) return notSupported('lists nested more than nine levels');
      const id=listDefinition({type:node.type.name,listStyle:node.attrs.listStyle,order:node.attrs.order??1},level);
      return map(node,item=>map(item,(block,index)=>{
        if (index && !['bullet_list','ordered_list'].includes(block.type.name)) return notSupported('multiple paragraphs or objects within a list item');
        return blocks(block,{id,level});
      }));
    }
    if (node.type.name==='table') {
      const {width,rows}=grid(node);
      function rowProperties(index:number) {
        const row=node.child(index);
        const mark=row.attrs.rowChange;
        const header=row.firstChild?.type.name==='table_header'?'<w:tblHeader/>':'';
        if (!header && !mark) return '';
        const tag=mark?.kind==='insertion'?'ins':'del';
        const change=mark?'<w:'+tag+' '+identity(schema.marks.reviewChange.create(mark))+'/>':'';
        return '<w:trPr>'+header+change+'</w:trPr>';
      }
      const borders=['top','left','bottom','right','insideH','insideV'].map(side=>'<w:'+side+' w:val="single" w:sz="6" w:space="0" w:color="000000"/>').join('');
      const margins=['top','left','bottom','right'].map(side=>'<w:'+side+' w:w="100" w:type="dxa"/>').join('');
      return '<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>'+borders+'</w:tblBorders><w:tblCellMar>'+margins+'</w:tblCellMar></w:tblPr><w:tblGrid>'+'<w:gridCol/>'.repeat(width)+'</w:tblGrid>'+rows.map((row,index)=>
        '<w:tr>'+rowProperties(index)+row.map(({cell,continuation})=>{
          const merge=continuation?'<w:vMerge/>':cell.attrs.rowspan>1?'<w:vMerge w:val="restart"/>':'';
          const span=cell.attrs.colspan>1?`<w:gridSpan w:val="${cell.attrs.colspan}"/>`:'';
          const fill=cell.attrs.background?`<w:shd w:val="clear" w:fill="${color(cell.attrs.background)}"/>`:'';
          let previous='';
          if (cell.attrs.formatChange && !continuation) {
            const old=requirePrior(cell.attrs.formatChange).background;
            previous='<w:tcPrChange '+changed(cell.attrs.formatChange)+'><w:tcPr>'+span+merge+(old?`<w:shd w:val="clear" w:fill="${color(old)}"/>`:'')+'</w:tcPr></w:tcPrChange>';
          }
          // Word requires a paragraph at the end of every cell.
          const end=cell.lastChild?.type.name==='paragraph'?'':'<w:p/>';
          return '<w:tc><w:tcPr>'+span+merge+fill+previous+'</w:tcPr>'+(continuation?'<w:p/>':map(cell,node=>blocks(node))+end)+'</w:tc>';
        }).join('')+'</w:tr>').join('')+'</w:tbl>';
    }
    return notSupported(`unsupported editor block (${node.type.name})`);
  }
  const hf=doc.attrs.headerFooter;
  let active=doc.attrs.page;
  const parts:string[]=[];
  const refsTags:string[]=[];
  function headerOrFooter(type:'header'|'footer',side:'default'|'first',slots:HeaderFooterContent) {
    if (!Object.values(slots).some(Boolean) && side!=='first') return;
    const path=`${type}-${side}.xml`;
    const tag=type==='header'?'hdr':'ftr';
    const paras=Object.entries(slots).filter(([,text])=>text).map(([align,text])=>{
      const content=text.split(/(\{pages?\}|\{title\}|\{date\})/).map((part:string)=>{
        if (part==='{page}'||part==='{pages}') return `<w:fldSimple w:instr="${part==='{page}'?'PAGE':'NUMPAGES'}"/>`;
        if (part==='{title}'||part==='{date}') return notSupported('dynamic title or date in a header or footer');
        return `<w:r><w:t xml:space="preserve">${escape(part)}</w:t></w:r>`;
      }).join('');
      return `<w:p><w:pPr><w:jc w:val="${align}"/></w:pPr>${content}</w:p>`;
    }).join('');
    zip.file('word/'+path,`${XML}<w:${tag} ${namespaces}>${paras||'<w:p/>'}</w:${tag}>`);
    parts.push(`<Override PartName="/word/${path}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${type}+xml"/>`);
    refsTags.push(`<w:${type}Reference w:type="${side}" r:id="${rel(type,path)}"/>`);
  }
  headerOrFooter('header','default',hf.header);headerOrFooter('footer','default',hf.footer);
  if (hf.differentFirstPage) {
    headerOrFooter('header','first',hf.firstHeader);headerOrFooter('footer','first',hf.firstFooter);
  }
  function layout(page:typeof DEFAULT_PAGE,change?:{before?:unknown}|null,extras=''):string {
    if (page.color!=='#ffffff') return notSupported('a custom page background');
    const dimensions=pageDimensionsPt(page);
    const m=page.margins;
    const paper=`<w:pgSz w:w="${twips(dimensions.width)}" w:h="${twips(dimensions.height)}" w:orient="${page.orientation}"/><w:pgMar w:top="${twips(m.top)}" w:right="${twips(m.right)}" w:bottom="${twips(m.bottom)}" w:left="${twips(m.left)}" w:header="${twips(hf.headerMargin)}" w:footer="${twips(hf.footerMargin)}" w:gutter="0"/>`;
    return paper+extras+(change?'<w:sectPrChange '+changed(change)+'><w:sectPr>'+layout(requirePrior(change).page,null,extras)+'</w:sectPr></w:sectPrChange>':'');
  }
  let activeChange=doc.attrs.formatChange;
  // Later sections inherit the first section's headers and continue its page numbers.
  let position=0;
  const sectionProperties=()=>{
    const references=position?'':refsTags.join('');
    const extras=position?'':`<w:pgNumType w:start="${hf.startNumber}"/>${hf.differentFirstPage?'<w:titlePg/>':''}`;
    position++;
    return '<w:sectPr>'+references+layout(active,activeChange,extras)+'</w:sectPr>';
  };
  const rendered=map(doc,node=>{
    if (node.type.name!=='page_break'||!node.attrs.section) return blocks(node);
    const previous=sectionProperties();
    active=node.attrs.section;
    activeChange=node.attrs.formatChange;
    return '<w:p><w:pPr>'+previous+'</w:pPr></w:p>';
  });
  const section=sectionProperties();
  if (comments.length) {
    rel('comments','comments.xml');
    parts.push('<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>');
    const entries:string[]=[], metadata:string[]=[];
    let sequence=0;
    const write=(note:typeof comments[number]['replies'][number],id:number,done:boolean,parent?:string)=>{
      const paragraphs=note.body.split('\n');
      let para='';
      const body=paragraphs.map(line=>{
        para=(++sequence).toString(16).padStart(8,'0').toUpperCase();
        return '<w:p w14:paraId="'+para+'"><w:r><w:t xml:space="preserve">'+escape(line)+'</w:t></w:r></w:p>';
      }).join('');
      entries.push('<w:comment w:id="'+id+'" w:author="'+escape(note.authorName)+'" w:date="'+new Date(note.createdAt).toISOString()+'">'+body+'</w:comment>');
      metadata.push('<w15:commentEx w15:paraId="'+para+'"'+(parent?' w15:paraIdParent="'+parent+'"':'')+' w15:done="'+(done?1:0)+'"/>');
      return para;
    };
    let next=comments.length;
    comments.forEach((comment,id)=>{
      const parent=write(comment,id,comment.resolved);
      for(const reply of comment.replies) write(reply,next++,false,parent);
    });
    zip.file('word/comments.xml',XML+'<w:comments xmlns:w="'+word+'" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml">'+entries.join('')+'</w:comments>');
    if (comments.some(c=>c.replies.length||c.resolved)) {
      refs.push('<Relationship Id="rId'+(refs.length+1)+'" Type="http://schemas.microsoft.com/office/2011/relationships/commentsExtended" Target="commentsExtended.xml"/>');
      parts.push('<Override PartName="/word/commentsExtended.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.commentsExtended+xml"/>');
      zip.file('word/commentsExtended.xml',XML+'<w15:commentsEx xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml">'+metadata.join('')+'</w15:commentsEx>');
    }
  }
  zip.file('word/document.xml',`${XML}<w:document ${namespaces}><w:body>${rendered}${section}</w:body></w:document>`);
  zip.file('word/_rels/document.xml.rels',`${XML}<Relationships xmlns="${rels}">${refs.join('')}</Relationships>`);
  zip.file('_rels/.rels',`${XML}<Relationships xmlns="${rels}"><Relationship Id="rId1" Type="${relation}/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file('word/numbering.xml',`${XML}<w:numbering xmlns:w="${word}">${lists.join('')}${lists.map((_,i)=>`<w:num w:numId="${i+1}"><w:abstractNumId w:val="${i+1}"/></w:num>`).join('')}</w:numbering>`);
  const fonts=`<w:rFonts w:ascii="${DEFAULT_FONT}" w:hAnsi="${DEFAULT_FONT}" w:cs="${DEFAULT_FONT}"/>`;
  const styles=PARAGRAPH_STYLES.map(def=>{
    const id=wordStyle(def.id), normal=def.id==='normal';
    const props=normal?'':`<w:pPr><w:keepNext/><w:spacing w:before="${twips(def.spaceBefore)}" w:after="${twips(def.spaceAfter)}"/>${/^h/.test(def.id)?`<w:outlineLvl w:val="${def.outlineLevel!-1}"/>`:''}</w:pPr>`;
    const text=normal?'':`<w:rPr>${def.italic?'<w:i/>':''}${def.color?`<w:color w:val="${def.color.slice(1)}"/>`:''}<w:sz w:val="${def.fontSize*2}"/></w:rPr>`;
    return `<w:style w:type="paragraph" w:styleId="${id}"${normal?' w:default="1"':''}><w:name w:val="${id.replace(/^Heading/,'heading ')}"/>${normal?'':'<w:basedOn w:val="Normal"/><w:next w:val="Normal"/>'}<w:qFormat/>${props}${text}</w:style>`;
  }).join('')+[...textStyles.values()].map(({id,base,formats})=>`<w:style w:type="paragraph" w:customStyle="1" w:styleId="${id}"><w:name w:val="FuzzyPeanut text ${id.slice(6)}"/><w:basedOn w:val="${wordStyle(base)}"/><w:next w:val="Normal"/><w:rPr>${properties(toMarks(formats)).props}</w:rPr></w:style>`).join('');
  zip.file('word/styles.xml',`${XML}<w:styles xmlns:w="${word}"><w:docDefaults><w:rPrDefault><w:rPr>${fonts}<w:sz w:val="${DEFAULT_FONT_SIZE*2}"/></w:rPr></w:rPrDefault></w:docDefaults>${styles}</w:styles>`);
  zip.file('[Content_Types].xml',`${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpg" ContentType="image/jpeg"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>${parts.join('')}</Types>`);
  const bytes=await zip.generateAsync({type:'arraybuffer',compression:'DEFLATE'});
  return new Blob([bytes],{type:mime});
}

export const docxFormat:DocumentFormat={id:'docx',label:'Word document (.docx)',extension:'docx',mimeType:mime,import:readDocx,export:writeDocx};
