import {grid} from './table';
import { authorOf, reviewRenderer, dateOf, sourceChange } from './review';
import { docFromJSON } from '../../model/document';
import { commentMarker, marker, markNotes, readNotes, type OfficeNote } from './notes';
import JSZip from 'jszip';
import type {Mark,Node as PMNode} from 'prosemirror-model';
import {schema} from '../../model/schema';
import {DEFAULT_HEADER_FOOTER, DEFAULT_PAGE, pageDimensionsPt, type HeaderFooterContent} from '../../model/page';
import type {DocumentFormat,ExportInput} from '../types';
import {openOfficeArchive} from './archive';
import {XML,attribute,child,children,descendants,documentContent,escape,exportImage,guardArchive,imageNode,map,notSupported,packagePath,resolvePage,safeLink,xml} from './common';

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

async function readDocx(file:Blob,filename:string) {
  if (file.size>16*1024*1024) throw new Error('DOCX packages must be 16 MiB or smaller.');
  const zip=await openOfficeArchive(await file.arrayBuffer());
  guardArchive(zip);
  const imageBudget={count:0,pixels:0,encodedBytes:0};
  const root=(await xml(zip,'word/document.xml'))!;
  if (root.namespaceURI!==word || root.localName!=='document') return notSupported('an unsupported Word document format');
  const moved=splitMoves(root);
  for (const [tag,label] of Object.entries({altChunk:'embedded alternate content',footnoteReference:'footnotes',endnoteReference:'endnotes',object:'embedded objects',pict:'legacy drawings',sdt:'content controls',instrText:'advanced fields',fldSimple:'advanced fields'})) {
    if (descendants(root,tag).length) notSupported(label);
  }
  const changes=[...descendants(root,'ins'),...descendants(root,'del')];
  for (const change of changes) {
    if (change.parentElement?.localName==='trPr' && change.parentElement.parentElement?.localName==='tr' &&
        change.parentElement.parentElement.parentElement?.localName==='tbl' && !children(change).length) continue;
    if (change.parentElement?.localName==='rPr' && change.parentElement.parentElement?.localName==='pPr' &&
        change.parentElement.parentElement.parentElement?.nextElementSibling?.localName==='p' && !children(change).length) continue;
    const expected=change.localName==='ins'?'t':'delText';
    if (change.parentElement?.localName!=='p' || !children(change).length ||
      children(change).some(run=>run.localName!=='r'||children(run).some(part=>!['rPr',expected].includes(part.localName))))
      return notSupported('tracked changes outside supported Word paragraph text');
  }
  const formatting=descendants(root,'rPrChange');
  for(const change of formatting) {
    const run=change.parentElement?.parentElement;
    if (change.parentElement?.localName!=='rPr' || run?.localName!=='r' || run.parentElement?.localName!=='p' ||
        children(run).some(n=>!['rPr','t'].includes(n.localName)) || children(change,'rPr').length!==1 ||
        children(change.parentElement,'rPrChange').length!==1)
      return notSupported('nested or non-text formatting revisions');
  }
  if (['pPrChange','sectPrChange','tblPrChange','tblGridChange','trPrChange','tcPrChange','numberingChange','cellIns','cellDel','cellMerge','customXmlInsRangeStart','customXmlDelRangeStart'].some(tag=>descendants(root,tag).length))
    return notSupported('tracked formatting or structural changes');
  if (Object.keys(zip.files).some(name=>/\/comments(?:Extensible|Ids)\.xml$/i.test(name)))
    return notSupported('extended Word comment metadata');
  const body=child(root,'body');
  if (!body) throw new Error('DOCX document body is missing.');
  const sections=descendants(root,'sectPr');
  if (sections.length>100 || sections.some(part=>part.parentElement!==body && (
      part.parentElement?.localName!=='pPr'||part.parentElement.parentElement?.parentElement!==body)))
    return notSupported('nested or excessive Word sections');
  const split=sections.filter(part=>part.parentElement!==body);
  if (split.length && (!child(body,'sectPr') || sections.some(part=>
      !['nextPage',undefined].includes(value(part,'type'))||children(part,'headerReference').length||
      children(part,'footerReference').length||Number(attribute(child(part,'cols'),'num')??1)>1)))
    return notSupported('continuous, multi-column or individually numbered headers and footers in Word sections');
  const relationships=await xml(zip,'word/_rels/document.xml.rels',true);
  if (children(relationships,'Relationship').some(ref=>attribute(ref,'TargetMode')==='External'&&!attribute(ref,'Type')?.endsWith('/hyperlink')))
    return notSupported('an external resource reference');
  const relationshipsById=new Map(children(relationships,'Relationship').map(link=>[attribute(link,'Id'),link]));
  const notes=new Map<string,OfficeNote>();
  const commentRelationship=children(relationships,'Relationship').find(ref=>attribute(ref,'Type')?.endsWith('/comments'));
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
  const styleXml=await xml(zip,'word/styles.xml',true);
  const defaults=child(child(child(styleXml,'docDefaults'),'rPrDefault'),'rPr');
  const theme=await xml(zip,'word/theme/theme1.xml',true);
  const scheme=theme?descendants(theme,'fontScheme')[0]:null;
  const styles=new Map(children(styleXml,'style').map(style=>[attribute(style,'styleId'),style]));
  const numbering=await xml(zip,'word/numbering.xml',true);
  const warnings=new Set<string>();
  if (split.length) warnings.add('Section paper sizes and margins are preserved. Pagination may differ from Word.');
  if (formatting.length) warnings.add('Pending Word character formatting can be accepted or rejected.');
  if (moved) warnings.add('A tracked move opens as a separate deletion and insertion. Accept or reject both sides together.');
  if (changes.length) warnings.add('Pending Word text changes remain editable. Imported changes are stored under your account, with source author names and dates retained as supplied by the file.');
  if (notes.size) warnings.add('Word comments will be saved under your account. Original author and date labels are preserved inside the comment text.');
  if (descendants(root,'rPr').some(prop=>children(prop).some(el=>!['rStyle','b','i','u','strike','rFonts','sz','color','shd','vertAlign','highlight','lang','szCs','bCs','iCs','rtl','noProof'].includes(el.localName))))
    warnings.add('Some Word text effects are unavailable in the editor and may look different.');
  const styleChain=(id:string|undefined):Element[]=>{
    const seen=new Set<string>(),chain:Element[]=[];
    while (id && styles.has(id)) {
      if (seen.has(id) || chain.length>=16) return notSupported('cyclic or deeply nested Word styles');
      seen.add(id);
      const style=styles.get(id)!;
      chain.unshift(style);
      id=value(style,'basedOn');
    }
    return chain;
  };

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
        (themeName?attribute(child(child(scheme??null,themeName.startsWith('major')?'majorFont':'minorFont'),'latin'),'typeface'):undefined);
      if (themeName&&!family) warnings.add('A theme font could not be resolved. The default font is used.');
      if (family) warnings.add('Office typefaces are retained by name. Unavailable fonts use local substitutes.');
      if (family) {
        if (/^[\p{L}\p{N} ._-]{1,100}$/u.test(family)) result.set('fontFamily',schema.mark('fontFamily',{family}));
        else warnings.add('An unrecognized font name was replaced with the editor default.');
      }
      const size=numeric(value(prop,'sz'),2);
      if (size!==undefined && size>0) result.set('fontSize',schema.mark('fontSize',{size}));
      const color=value(prop,'color');
      if (color && /^[\da-f]{6}$/i.test(color)) result.set('color',schema.mark('color',{color:'#'+color}));
      const shading=attribute(child(prop,'shd'),'fill');
      if (shading && /^[\da-f]{6}$/i.test(shading)) result.set('highlight',schema.mark('highlight',{color:'#'+shading}));
      const vertical=value(prop,'vertAlign');
      if (vertical==='superscript'||vertical==='subscript') result.set(vertical,schema.mark(vertical));
      if (child(prop,'highlight')) warnings.add('Word preset highlights may differ from native document colors.');
    }
    return [...result.values()];
  }

  async function paragraph(element:Element):Promise<PMNode[]> {
    const props=child(element,'pPr');
    const styleId=value(props,'pStyle');
    const chain=styleChain(styleId??'Normal');
    const styleName=editorStyle(value(chain.at(-1)??null,'name')??styleId??'Normal');
    if (styleId && styleName==='normal' && !/^normal$|^defaultparagraphfont$/i.test(styleId))
      warnings.add('Custom paragraph styles were imported as editable formatting; their style names are not retained.');
    const attrs:Record<string,unknown>={style:styleName};
    for (const prop of [...chain.map(style=>child(style,'pPr')),props]) {
      const align=value(prop,'jc');
      if (align && ['left','center','right','both'].includes(align)) attrs.align=align==='both'?'justify':align;
      const indentation=child(prop,'ind');
      const left=numeric(attribute(indentation,'left')??attribute(indentation,'start'),20);
      const right=numeric(attribute(indentation,'right')??attribute(indentation,'end'),20);
      const first=numeric(attribute(indentation,'firstLine'),20);
      const hanging=numeric(attribute(indentation,'hanging'),20);
      if (left!==undefined) attrs.indent=left;
      if (right!==undefined) attrs.rightIndent=right;
      if (first!==undefined||hanging!==undefined) attrs.firstIndent=first??-hanging!;
      const spacing=child(prop,'spacing');
      for (const [key,source] of [['spaceBefore','before'],['spaceAfter','after']] as const) {
        const number=numeric(attribute(spacing,source),20);
        if (number!==undefined) attrs[key]=number;
      }
      const line=numeric(attribute(spacing,'line'),240);
      if (line && (!attribute(spacing,'lineRule')||attribute(spacing,'lineRule')==='auto')) attrs.lineHeight=line;
      else if (line) warnings.add('An exact Word line height was converted to the default line height.');
    }
    const result:PMNode[]=[];
    let inline:PMNode[]=[];
    const flush=()=>{result.push(schema.node('paragraph',attrs,inline));inline=[];};
    if (child(props,'pageBreakBefore') && !['0','false','off'].includes(value(props,'pageBreakBefore')??'')) result.push(schema.node('page_break'));
    async function appendRun(run:Element,link?:string,review?:Mark) {
      const prop=child(run,'rPr');
      const format=child(prop,'rPrChange');
      if (format) {
        const old=child(format,'rPr')!;
        if (children(old).some(n=>!['b','i','u','strike','rFonts','sz','color','shd','vertAlign','lang','szCs','bCs','iCs'].includes(n.localName)))
          return notSupported('unavailable previous run formatting');
        review=sourceChange('formatting',attribute(format,'author'),attribute(format,'date'),runMarks([old]).map(m=>m.toJSON()));
      }
      const characterStyle=value(prop,'rStyle');
      if (characterStyle) warnings.add('Custom character styles were imported as editable formatting; their style names are not retained.');
      const marks=runMarks([defaults,...chain.map(style=>child(style,'rPr')), ...styleChain(characterStyle).map(style=>child(style,'rPr')),prop].filter((p):p is Element=>!!p),link);
      for (const part of children(run)) {
        if (review) {
          if (part.localName==='t'||part.localName==='delText') {
            if(part.textContent) inline.push(schema.text(part.textContent,review.addToSet(marks)));
          }
          continue;
        }
        switch (part.localName) {
          case 'rPr': case 'lastRenderedPageBreak': break;
          case 'commentReference': if(!notes.has(attribute(part,'id')??'')) return notSupported('a missing Word comment'); break;
          case 't': if (part.textContent) inline.push(schema.text(part.textContent,marks)); break;
          case 'tab': inline.push(schema.text('\t',marks)); break;
          case 'noBreakHyphen': inline.push(schema.text('\u2011',marks)); break;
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
            inline.push(await imageNode(zip,imageBudget,packagePath('word/',attribute(relation,'Target')??''),{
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
        const review=sourceChange(node.localName==='ins'?'insertion':'deletion',attribute(node,'author'),attribute(node,'date'));
        for(const run of children(node,'r')) await appendRun(run,undefined,review);
      } else if (node.localName==='r') await appendRun(node);
      else if (node.localName==='hyperlink') {
        const link=relationshipsById.get(attribute(node,'id'));
        if (!link || !attribute(link,'Type')?.endsWith('/hyperlink')) return notSupported('an internal bookmark hyperlink');
        for (const run of children(node)) {
          if (run.localName!=='r') return notSupported('unsupported hyperlink content');
          await appendRun(run,safeLink(attribute(link,'Target')??''));
        }
      } else if (!['pPr','bookmarkStart','bookmarkEnd','proofErr'].includes(node.localName)) return notSupported(`unsupported Word paragraph content (${node.localName})`);
    }
    if (inline.length || !result.length) flush();
    const boundaries=children(child(props,'rPr')).filter(n=>['ins','del'].includes(n.localName));
    if (boundaries.length) {
      if (boundaries.length!==1||result.length!==1||element.parentElement!==body||child(props,'numPr')||child(props,'sectPr'))
        return notSupported('an overlapping Word paragraph revision');
      const boundary=boundaries[0];
      const change=sourceChange(boundary.localName==='ins'?'insertion':'deletion',attribute(boundary,'author'),attribute(boundary,'date'));
      result[0]=result[0].type.create({...result[0].attrs,breakChange:change.attrs},result[0].content);
    }
    return result;
  }

  async function blocks(elements:Element[]):Promise<PMNode[]> {
    const output:PMNode[]=[];
    let list:{id:string;type:string;start:number;items:PMNode[]}|undefined;
    const flush=()=>{
      if (list) output.push(schema.node(list.type,{order:list.start},list.items));
      list=undefined;
    };
    for (const element of elements) {
      if (element.localName==='p') {
        const content=await paragraph(element);
        const boundary=child(child(element,'pPr'),'sectPr');
        if (boundary) {
          flush();
          if (child(child(element,'pPr'),'numPr')) return notSupported('a Word section boundary in a list');
          if (children(element).some(item=>item.localName!=='pPr')) output.push(...content);
          output.push(schema.node('page_break',{section:sectionPage(sections[sections.indexOf(boundary)+1])}));
          continue;
        }
        const num=child(child(element,'pPr'),'numPr');
        const id=value(num,'numId');
        if (id && id!=='0') {
          if (value(num,'ilvl') && value(num,'ilvl')!=='0') return notSupported('nested Word list numbering');
          const instance=children(numbering,'num').find(n=>attribute(n,'numId')===id);
          const abstract=children(numbering,'abstractNum').find(n=>attribute(n,'abstractNumId')===value(instance??null,'abstractNumId'));
          const level=children(abstract??null,'lvl').find(n=>attribute(n,'ilvl')==='0')??null;
          const format=value(level,'numFmt');
          if (!['bullet','decimal'].includes(format??'') || child(instance??null,'lvlOverride')) return notSupported('custom Word list numbering');
          const type=format==='bullet'?'bullet_list':'ordered_list';
          if (!list || list.id!==id) {flush(); list={id,type,start:numeric(value(level,'start'))??1,items:[]};}
          if (content.some(node=>node.type.name!=='paragraph')) return notSupported('page breaks within Word lists');
          list.items.push(schema.node('list_item',null,content));
        } else {flush();output.push(...content);}
      } else if (element.localName==='tbl') {
        flush();
        const rows:PMNode[][]=[];
        const revisions:(Mark|null)[]=[];
        const merges=new Map<number,{row:number;index:number}>();
        for (const row of children(element,'tr')) {
          const props=children(row,'trPr');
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
            const content=await blocks(children(cell).filter(el=>el.localName!=='tcPr'));
            const background=attribute(child(props,'shd'),'fill');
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
              colspan,background:background&&/^[a-f\d]{6}$/i.test(background)?'#'+background:null,
            },content.length?content:[schema.node('paragraph')]));
          }
          for (const start of merges.keys()) if (!continued.has(start)) merges.delete(start);
          if (!col) return notSupported('an empty Word table row');
          rows.push(cells);
        }
        if (!rows.length) return notSupported('an empty Word table');
        if (revisions.some(Boolean) && (revisions.every(Boolean) || rows.some(row=>row.some(cell=>cell.attrs.rowspan>1))))
          return notSupported('tracked table rows with no unchanged row or with vertical merges');
        const table=schema.node('table',null,rows.map((row,index)=>schema.node('table_row',{rowChange:revisions[index]?.attrs??null},row)));
        grid(table);
        output.push(table);
        warnings.add('Word table widths and pagination may be adjusted to the editor layout.');
      } else if (element.localName!=='sectPr') return notSupported(`unsupported Word body content (${element.localName})`);
    }
    flush();
    return output;
  }

  function sectionPage(section:Element|null) {
    const size=child(section,'pgSz'),margins=child(section,'pgMar');
    return size?resolvePage(numeric(attribute(size,'w'),20)??612,numeric(attribute(size,'h'),20)??792,{
      top:numeric(attribute(margins,'top'),20)??72,right:numeric(attribute(margins,'right'),20)??72,
      bottom:numeric(attribute(margins,'bottom'),20)??72,left:numeric(attribute(margins,'left'),20)??72,
    }):DEFAULT_PAGE;
  }
  const section=child(body,'sectPr');
  const margins=child(section,'pgMar');
  const page=sectionPage(sections[0]??null);
  const headerFooter=structuredClone(DEFAULT_HEADER_FOOTER);
  headerFooter.differentFirstPage=!!child(section,'titlePg');
  headerFooter.startNumber=numeric(attribute(child(section,'pgNumType'),'start'))??1;
  headerFooter.headerMargin=numeric(attribute(margins,'header'),20)??36;
  headerFooter.footerMargin=numeric(attribute(margins,'footer'),20)??36;
  for (const type of ['header','footer'] as const) {
    for (const reference of children(section,type+'Reference')) {
      const side=attribute(reference,'type');
      if (!['first','default'].includes(side??'')) return notSupported('different even-page headers or footers');
      const ref=relationshipsById.get(attribute(reference,'id'));
      if (!ref || attribute(ref,'TargetMode')==='External' || !attribute(ref,'Type')?.endsWith('/'+type)) return notSupported('an external header or footer');
      const part=(await xml(zip,packagePath('word/',attribute(ref,'Target')??'')))!;
      const slots=(side==='first'?headerFooter[type==='header'?'firstHeader':'firstFooter']:headerFooter[type]);
      for (const paragraph of children(part)) {
        if (paragraph.localName!=='p') return notSupported('a table or object in a Word header or footer');
        const align=value(child(paragraph,'pPr'),'jc');
        const slot=align==='center'||align==='right'?align:'left';
        let text='';
        for (const run of children(paragraph)) {
          if (run.localName==='pPr') continue;
          if (run.localName==='fldSimple') {
            const field=(attribute(run,'instr')??'').trim();
            if (field==='PAGE') text+='{page}';
            else if (field==='NUMPAGES') text+='{pages}';
            else return notSupported('an unsupported Word header or footer field');
          } else if (run.localName==='r' && children(run).every(part=>['rPr','t'].includes(part.localName))) {
            text+=children(run,'t').map(t=>t.textContent).join('');
          } else return notSupported('a complex Word header or footer');
        }
        if (slots[slot] && text) return notSupported('a multi-line Word header or footer');
        slots[slot]+=text;
      }
    }
  }
  const parsed=docFromJSON(documentContent(await blocks(children(body)),page,headerFooter));
  return {title:filename.replace(/\.docx$/i,''),...readNotes(parsed,notes),warnings:[...warnings]};
}

function twips(value:number) {return Math.round(value*20);}
function color(raw:string) {
  if (/^#[\da-f]{6}$/i.test(raw)) return raw.slice(1);
  if (/^#[\da-f]{3}$/i.test(raw)) return [...raw.slice(1)].map(n=>n+n).join('');
  return notSupported('a color outside the DOCX hexadecimal palette');
}

async function writeDocx({doc,comments}:ExportInput) {
  const renderText=reviewRenderer();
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
  function properties(marks:readonly Mark[]) {
    let props='',link:string|undefined;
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
  function blocks(node:PMNode,list?:number):string {
    if (node.type.name==='paragraph') {
      const a=node.attrs;
      let boundary='';
      if (a.breakChange) {
        if (list) return notSupported('a tracked list boundary');
        const mark=schema.marks.reviewChange.create(a.breakChange);
        const tag=mark.attrs.kind==='insertion'?'ins':'del';
        boundary='<w:rPr><w:'+tag+' '+identity(mark)+'/></w:rPr>';
      }
      const align=a.align?`<w:jc w:val="${a.align==='justify'?'both':escape(a.align)}"/>`:'';
      const spacing=`<w:spacing${a.spaceBefore!=null?` w:before="${twips(a.spaceBefore)}"`:''}${a.spaceAfter!=null?` w:after="${twips(a.spaceAfter)}"`:''}${a.lineHeight?` w:line="${Math.round(a.lineHeight*240)}" w:lineRule="auto"`:''}/>`;
      const ind=`<w:ind w:left="${twips(a.indent)}" w:right="${twips(a.rightIndent)}" ${a.firstIndent<0?`w:hanging="${twips(-a.firstIndent)}"`:`w:firstLine="${twips(a.firstIndent)}"`}/>`;
      return `<w:p><w:pPr><w:pStyle w:val="${wordStyle(a.style)}"/>${list?`<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${list}"/></w:numPr>`:''}${spacing}${ind}${align}${boundary}</w:pPr>${renderText(node,inline,revision)}</w:p>`;
    }
    if (node.type.name==='page_break') return '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';
    if (node.type.name==='bullet_list'||node.type.name==='ordered_list') {
      const type=node.type.name==='bullet_list'?'bullet':'decimal';
      if (node.attrs.listStyle!==(type==='bullet'?'disc':'decimal')) return notSupported('custom list markers');
      const id=lists.length+1;
      lists.push(`<w:abstractNum w:abstractNumId="${id}"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="${node.attrs.order??1}"/><w:numFmt w:val="${type}"/><w:lvlText w:val="${type==='bullet'?'•':'%1.'}"/><w:lvlJc w:val="left"/></w:lvl></w:abstractNum>`);
      return map(node,item=>{
        if (item.childCount!==1) return notSupported('nested lists or multiple paragraphs within a list item');
        return blocks(item.firstChild!,id);
      });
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
      return '<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid>'+'<w:gridCol/>'.repeat(width)+'</w:tblGrid>'+rows.map((row,index)=>
        '<w:tr>'+rowProperties(index)+row.map(({cell,continuation})=>{
          const merge=continuation?'<w:vMerge/>':cell.attrs.rowspan>1?'<w:vMerge w:val="restart"/>':'';
          const span=cell.attrs.colspan>1?`<w:gridSpan w:val="${cell.attrs.colspan}"/>`:'';
          const fill=cell.attrs.background?`<w:shd w:val="clear" w:fill="${color(cell.attrs.background)}"/>`:'';
          return '<w:tc><w:tcPr>'+span+merge+fill+'</w:tcPr>'+(continuation?'<w:p/>':map(cell,node=>blocks(node)))+'</w:tc>';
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
  function layout(page:typeof DEFAULT_PAGE) {
    if (page.color!=='#ffffff') return notSupported('a custom page background');
    const dimensions=pageDimensionsPt(page);
    const m=page.margins;
    return `<w:sectPr>${refsTags.join('')}<w:pgSz w:w="${twips(dimensions.width)}" w:h="${twips(dimensions.height)}" w:orient="${page.orientation}"/><w:pgMar w:top="${twips(m.top)}" w:right="${twips(m.right)}" w:bottom="${twips(m.bottom)}" w:left="${twips(m.left)}" w:header="${twips(hf.headerMargin)}" w:footer="${twips(hf.footerMargin)}" w:gutter="0"/><w:pgNumType w:start="${hf.startNumber}"/>${hf.differentFirstPage?'<w:titlePg/>':''}</w:sectPr>`;
  }
  const rendered=map(doc,node=>{
    if (node.type.name!=='page_break'||!node.attrs.section) return blocks(node);
    if (refsTags.length || hf.startNumber!==1) return notSupported('individual headers or numbering in Word sections');
    const previous=layout(active);
    active=node.attrs.section;
    return '<w:p><w:pPr>'+previous+'</w:pPr></w:p>';
  });
  const section=layout(active);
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
  const styles=['normal','title','subtitle','h1','h2','h3','h4','h5','h6'];
  zip.file('word/styles.xml',`${XML}<w:styles xmlns:w="${word}">${styles.map((name,i)=>`<w:style w:type="paragraph" w:styleId="${wordStyle(name)}"${i===0?' w:default="1"':''}><w:name w:val="${wordStyle(name)}"/>${i===0?'':'<w:basedOn w:val="Normal"/>'}${i>=3?`<w:pPr><w:outlineLvl w:val="${i-3}"/></w:pPr>`:''}${i>0?`<w:rPr><w:b/><w:sz w:val="${[22,48,30,36,30,26,24,22,22][i]}"/></w:rPr>`:''}</w:style>`).join('')}</w:styles>`);
  zip.file('[Content_Types].xml',`${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpg" ContentType="image/jpeg"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>${parts.join('')}</Types>`);
  const bytes=await zip.generateAsync({type:'arraybuffer',compression:'DEFLATE'});
  return new Blob([bytes],{type:mime});
}

export const docxFormat:DocumentFormat={id:'docx',label:'Word document (.docx)',extension:'docx',mimeType:mime,import:readDocx,export:writeDocx};
