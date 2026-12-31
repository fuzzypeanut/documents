import type {Mark,Node as PMNode} from 'prosemirror-model';
import type JSZip from 'jszip';
import {BLURRED_PICTURES,EDIT_PICTURE,PICTURE_LIMITS,SMALLER_PICTURES,storedPicture} from '../../model/raster';
import {docFromJSON, docToJSON} from '../../model/document';
import {DEFAULT_PAGE, PAPER_SIZES, validateMargins, type PageSetup, type HeaderFooterSetup} from '../../model/page';
import {breakHasTarget} from '../../model/formatting';
import {schema} from '../../model/schema';
import {budgetOf,byteLength,truncateBytes} from './limits';
import {DEFAULT_FONT,styleDef} from '../../model/styles';

export type Package = JSZip;
export const XML = '<?xml version="1.0" encoding="UTF-8"?>';
export const notSupported = (feature:string): never => {
  throw new Error(`This file contains ${feature}. Conversion stopped to preserve the original content.`);
};
export const escape = (value:unknown) => String(value).replace(/[&<>"']/g,ch=>({
  '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;',
})[ch]!).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'');
export const children = (node:Element|null, name?:string) => Array.from(node?.children??[]).filter(el=>!name || el.localName===name);
export const child = (node:Element|null, name:string) => children(node,name)[0]??null;
export const attribute = (node:Element|null, name:string) => Array.from(node?.attributes??[]).find(attr=>attr.localName===name)?.value;
export const descendants = (node:Element, name:string) => Array.from(node.getElementsByTagNameNS('*',name));
export function map(node:PMNode, fn:(child:PMNode,index:number)=>string):string {
  let output='';
  node.forEach((child,_,index)=>{output+=fn(child,index);});
  return output;
}
export async function xml(zip:Package, name:string, optional=false):Promise<Element|null> {
  const file=zip.file(name);
  if (!file && optional) return null;
  if (!file) throw new Error(`Office package is missing ${name}.`);
  const bytes=await file.async('uint8array');
  const source=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  if (/<!\s*(DOCTYPE|ENTITY)/i.test(source) || source.includes('\0')) notSupported('XML document types or entities');
  const budget=budgetOf(zip);
  budget.parse(source);
  await budget.pause();
  const parsed=new DOMParser().parseFromString(source,'application/xml');
  if (parsed.doctype || parsed.getElementsByTagNameNS('*','parsererror').length) throw new Error('Malformed Office XML.');
  const stack:[Element,number][]=[[parsed.documentElement,0]];
  let count=0;
  while (stack.length) {
    const [element,depth]=stack.pop()!;
    if (++count>100_000 || depth>40 || element.attributes.length>100) throw new Error('Office XML exceeds structural limits.');
    const inside=children(element);
    // The converter reads properties and styles again for each paragraph that uses them.
    if (inside.length>100 && /(Pr|-properties|^style|^list-style|^abstractNum|^num)$/.test(element.localName)) throw new Error('Office XML exceeds structural limits.');
    for (const next of inside) stack.push([next,depth+1]);
  }
  return parsed.documentElement;
}

export function packagePath(base:string,target:string) {
  if (!/^[a-z\d_./%+ -]+$/i.test(target) || target.includes('%') || target.split('/').includes('..')) notSupported('an unsupported package reference');
  const normalized=(target.startsWith('/')?target.slice(1):base+target).split('/').filter(part=>part && part!=='.').join('/');
  if (!normalized) throw new Error('Invalid Office resource reference.');
  return normalized;
}

export function safeLink(url:string) {
  if (!/^(https?:\/\/|mailto:)/i.test(url) || /[\u0000-\u0020\u007f-\u009f]/.test(url) || byteLength(url)>2048) notSupported('an unsafe or unsupported hyperlink');
  const parsed=new URL(url);
  if (parsed.username || parsed.password) notSupported('a hyperlink containing credentials');
  return url;
}

/** Font names the service accepts. Its limit counts bytes. */
export const fontAllowed = (family:string) => /^[\p{L}\p{N} ._-]+$/u.test(family) && byteLength(family)<=128;

export function resolvePage(width:number,height:number,margins:PageSetup['margins']):PageSetup {
  const orientation=width>height?'landscape':'portrait';
  const [short,long]=[width,height].sort((a,b)=>a-b);
  const size=(Object.keys(PAPER_SIZES) as PageSetup['size'][]).find(key=>{
    const paper=PAPER_SIZES[key];
    return Math.abs(paper.width-short)<2 && Math.abs(paper.height-long)<2;
  });
  if (!size) return notSupported('a custom page size');
  const page:PageSetup={...DEFAULT_PAGE,size,orientation,margins};
  if (validateMargins(page)) notSupported('page margins outside the editor limits');
  return page;
}

export function documentContent(blocks:PMNode[],page?:PageSetup,headerFooter?:HeaderFooterSetup,formatChange:unknown=null) {
  for (const slots of headerFooter?[headerFooter.header,headerFooter.footer,headerFooter.firstHeader,headerFooter.firstFooter]:[])
    if (Object.values(slots).some(text=>byteLength(text)>1000)) notSupported('a header or footer that is too long');
  const doc=schema.node('doc',{...(page&&{page}),...(headerFooter&&{headerFooter}),formatChange},blocks.length?blocks:[schema.node('paragraph')]);
  const content=docToJSON(doc);
  docFromJSON(content);
  return content;
}

export type ImageBudget = { count:number; pixels:number; encodedBytes:number; files?:number };
/** All pictures together. Each one is decoded, made smaller and given back before the next one. */
const MAX_PIXELS=160_000_000;
const MAX_ENCODED=20*1024*1024;
/** What different pictures have together. The document has less room in the end, so more would only take time. */
const TOGETHER=6*1024*1024;
/** Every picture can have this much, however small its file is. */
const LEAST_ENCODED=40_000;

/** The PNG text that a picture can have. Larger files get more, and pictures that are used many times get less at the end. */
async function encodedLimit(zip:Package,budget:ImageBudget,size:number) {
  if (budget.files===undefined) {
    budget.files=0;
    for (const file of zip.file(/\.(png|jpe?g)$/i)) budget.files+=(await file.async('uint8array')).length;
  }
  const share=Math.max(LEAST_ENCODED,Math.floor(TOGETHER*size/budget.files));
  const room=MAX_ENCODED-budget.encodedBytes;
  return Math.min(EDIT_PICTURE,share<=room/2?share:Math.max(LEAST_ENCODED,Math.floor(room/4)));
}

export async function imageNode(zip:Package,budget:ImageBudget,warnings:Set<string>,path:string,attrs:{alt?:string;width?:number;height?:number;wrap?:string}={}) {
  if (++budget.count>128) throw new Error('This Office file contains too many images.');
  const file=zip.file(path);
  if (!file) throw new Error('An embedded image is missing from the Office file.');
  const bytes=await file.async('arraybuffer');
  const type=/\.png$/i.test(path)?'image/png':/\.jpe?g$/i.test(path)?'image/jpeg':'';
  if (!type || bytes.byteLength>12*1024*1024) return notSupported('an unsupported or oversized embedded image');
  await budgetOf(zip).pause();
  const picture=await storedPicture(new Blob([bytes],{type}),await encodedLimit(zip,budget,bytes.byteLength),attrs.width);
  if (!picture) throw new Error('An embedded image is malformed or too large. '+PICTURE_LIMITS);
  const {src,width,height}=picture;
  budget.pixels+=width*height;
  if (budget.pixels>MAX_PIXELS) throw new Error('The images in this Office file have more than 160 million pixels together.');
  budgetOf(zip).produce(src.length);
  budget.encodedBytes+=src.length;
  if (budget.encodedBytes>MAX_ENCODED) throw new Error('The converted images exceed the combined import limit.');
  if (picture.smaller) warnings.add(picture.blurred?BLURRED_PICTURES:SMALLER_PICTURES);
  return schema.node('image',{src,alt:truncateBytes(attrs.alt??'',512),
    width:attrs.width??width,height:attrs.height??height,wrap:attrs.wrap??'inline'});
}

export function exportImage(zip:Package, dir:string, id:number, node:PMNode) {
  if (!['inline','left','right','block'].includes(node.attrs.wrap)) notSupported('floating or wrapped images');
  const [,type,data]=/^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+=*)$/.exec(node.attrs.src)??[];
  if (!type) return notSupported('an image that is not embedded PNG or JPEG');
  const path=`${dir}/image${id}.${type==='jpeg'?'jpg':'png'}`;
  zip.file(path,data,{base64:true});
  return {path,type:`image/${type}`};
}

export function guardArchive(zip:Package) {
  if (Object.keys(zip.files).some(name=>/(^|\/)(vbaProject[^/]*|embeddings|activex|scripts|basic|Object ?\d+)(\/|$)/i.test(name))) {
    notSupported('macros, scripts or embedded objects');
  }
}

/** A pending paragraph mark can only be decided while a paragraph follows it. */
export function checkBreaks<T extends readonly PMNode[]>(blocks:T):T {
  const visit=(node:PMNode,parent:PMNode,index:number,list:PMNode|null,itemIndex:number)=>{
    if (node.attrs.breakChange && !breakHasTarget(parent,index,list,itemIndex))
      notSupported('a tracked paragraph mark beside a table, list or section boundary');
    if (!node.isTextblock) node.forEach((item,_,i)=>visit(item,node,i,node.type===schema.nodes.list_item?parent:null,index));
  };
  const doc=schema.nodes.doc.create(null,blocks);
  doc.forEach((node,_,index)=>visit(node,doc,index,null,0));
  return blocks;
}

/** Formatting the editor's own paragraph style already supplies is not repeated on every run. */
export function withoutStyleMarks(marks:Mark[],style:string) {
  const def=styleDef(style);
  return marks.filter(mark=>!(
    (mark.type.name==='fontFamily'&&mark.attrs.family===DEFAULT_FONT)||
    (mark.type.name==='fontSize'&&mark.attrs.size===def.fontSize)||
    (mark.type.name==='color'&&mark.attrs.color.toLowerCase()===(def.color??'#000000'))||
    (mark.type.name==='italic'&&def.italic)));
}

const luminance=(color:string)=>[.2126,.7152,.0722].reduce((sum,weight,index)=>{
  const part=parseInt(color.slice(1+index*2,3+index*2),16)/255;
  return sum+weight*(part<=.04045?part/12.92:((part+.055)/1.055)**2.4);
},0);
/** The contrast of two colors, as WCAG defines it. */
const contrast=(a:string,b:string)=>{
  const [dark,light]=[luminance(a),luminance(b)].sort((x,y)=>x-y);
  return (light+.05)/(dark+.05);
};
/**
 * Office shows text without a color of its own in white on a dark background. The editor has no such rule, and no background
 * for paragraphs: text in a light color keeps it as a highlight.
 */
export function readableMarks(marks:Mark[],chosen:boolean,style:string,cell:string|null,paragraph:string|null) {
  const set=(name:string):string|undefined=>marks.find(mark=>mark.type.name===name)?.attrs.color;
  const behind=set('highlight')??cell, color=set('color')??styleDef(style).color??'#000000';
  // A color that the style of the editor has too is left out of the marks. Here it must stay, or it would be automatic in the next file.
  if (!set('color')&&behind&&contrast('#ffffff',behind)>contrast('#000000',behind)) return [...marks,schema.mark('color',{color:chosen?color:'#ffffff'})];
  if (!chosen) return marks;
  return !set('highlight')&&paragraph&&contrast(color,cell??'#ffffff')<3&&contrast(color,paragraph)>=3?[...marks,schema.mark('highlight',{color:paragraph})]:marks;
}

/** The selected file remains local. Saving a copy never reserializes or opens the package. */
export function downloadOriginal(file: File) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = file.name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
}
