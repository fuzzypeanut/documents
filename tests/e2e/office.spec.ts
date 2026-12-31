import { expect, test, type Page } from '@playwright/test';
import JSZip from 'jszip';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { blank, docJSON, menu } from './fixtures';

const word='http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const office='urn:oasis:names:tc:opendocument:xmlns:office:1.0';
const text='urn:oasis:names:tc:opendocument:xmlns:text:1.0';

async function fixture(kind:'docx'|'odt',unsupported=false) {
  const zip=new JSZip();
  if (kind==='docx') {
    const rows=Array.from({length:45},(_,index)=>'<w:tr><w:tc><w:p><w:r><w:t>Line '+(index+1)+'</w:t></w:r></w:p></w:tc></w:tr>').join('');
    zip.file('word/document.xml','<w:document xmlns:w="'+word+'"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Technical report</w:t></w:r></w:p><w:p><w:r><w:rPr><w:b/><w:i/></w:rPr><w:t>Editable contract</w:t></w:r></w:p>'+(unsupported?'<w:p><w:r><w:footnoteReference w:id="1"/></w:r></w:p>':'<w:p><w:r><w:br w:type="page"/></w:r></w:p><w:tbl>'+rows+'</w:tbl>')+'</w:body></w:document>');
  } else {
    zip.file('mimetype','application/vnd.oasis.opendocument.text',{compression:'STORE'});
    zip.file('content.xml','<office:document-content xmlns:office="'+office+'" xmlns:text="'+text+'" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"><office:automatic-styles><style:style style:name="Emphasis" style:family="text"><style:text-properties fo:font-style="italic"/></style:style></office:automatic-styles><office:body><office:text><text:h text:outline-level="1">Business correspondence</text:h><text:p><text:span text:style-name="Emphasis">Editable résumé</text:span></text:p>'+(unsupported?'<text:p><office:annotation><text:p>Review note</text:p></office:annotation></text:p>':'')+'</office:text></office:body></office:document-content>');
  }
  return zip.generateAsync({type:'nodebuffer',compression:'DEFLATE'});
}

for(const kind of ['docx','odt'] as const){
  test(kind+' imports editable content, downloads an Office package and reopens it',async({page})=>{
    const errors=await blank(page);
    page.on('dialog',dialog=>dialog.accept());
    await page.locator('#fp-import-input').setInputFiles({name:'fixture.'+kind,mimeType:'application/octet-stream',buffer:await fixture(kind)});
    const heading=kind==='docx'?'Technical report':'Business correspondence';
    await expect(page.locator('.fp-editor').getByText(heading,{exact:true})).toBeVisible();
    expect((await docJSON(page)).content[0].attrs.style).toBe('h1');
    if(kind==='docx'){
      await expect(page.locator('.fp-table-page-spacer').first()).toBeAttached();
      await expect(page.locator('.fp-editor td').getByText('Line 45',{exact:true})).toBeAttached();
    }
    const editor=page.locator('.fp-editor');
    await editor.getByText(heading,{exact:true}).click();
    await page.keyboard.press('End');
    await page.keyboard.insertText(' browser edit');
    await expect(editor.getByText(/browser edit/)).toBeVisible();
    const download=page.waitForEvent('download');
    await menu(page,'File','Download',kind==='docx'?'Word document (.docx)':'OpenDocument text (.odt)');
    const asset=await download;
    const directory=process.env.OFFICE_OUTPUT;
    if(directory){
      await mkdir(directory,{recursive:true});
      await asset.saveAs(join(directory,'documents.'+kind));
    }
    const buffer=await readFile((await asset.path())!);
    expect(Object.keys((await JSZip.loadAsync(buffer)).files)).toContain(kind==='docx'?'word/document.xml':'content.xml');
    await page.locator('#fp-import-input').setInputFiles({name:'round-trip.'+kind,mimeType:'application/octet-stream',buffer});
    await expect(page.locator('#fp-title-input')).toHaveValue('round-trip');
    await expect.poll(async()=>JSON.stringify(await docJSON(page))).toContain('browser edit');
    await expect.poll(async()=>JSON.stringify(await docJSON(page))).toContain(heading);
    expect(errors).toEqual([]);
  });

  test(kind+' warns about unsupported content and preserves the open document',async({page})=>{
    await blank(page);
    await page.keyboard.insertText('Keep this document');
    await page.locator('#fp-import-input').setInputFiles({name:'unsupported.'+kind,mimeType:'application/octet-stream',buffer:await fixture(kind,true)});
    await expect(page.getByText(/Conversion stopped to preserve the original content/)).toBeVisible();
    await expect(page.locator('.fp-editor')).toContainText('Keep this document');
  });
}

test('imports a photo with fewer pixels, at the same size on the page, and says so',async({page})=>{
  await blank(page);
  const asked:string[]=[];
  page.on('dialog',dialog=>{asked.push(dialog.message());void dialog.accept();});
  const photo=await page.evaluate(()=>{
    const canvas=Object.assign(document.createElement('canvas'),{width:8160,height:6120}), context=canvas.getContext('2d')!, image=context.createImageData(8160,6120);
    for (let at=0;at<image.data.length;at++) image.data[at]=at%4===3?255:128+Math.random()*24;
    context.putImageData(image,0,0);
    return canvas.toDataURL('image/jpeg',.8).split(',')[1];
  });
  const zip=await JSZip.loadAsync(await fixture('docx'));
  const drawing='<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="5715000" cy="4286250"/><wp:docPr id="1" name="Photo"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="rId1"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>';
  zip.file('word/document.xml',(await zip.file('word/document.xml')!.async('string')).replace('</w:body>',drawing+'</w:body>'));
  zip.file('word/_rels/document.xml.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/photo.jpeg"/></Relationships>');
  zip.file('word/media/photo.jpeg',photo,{base64:true});
  await page.locator('#fp-import-input').setInputFiles({name:'photo.docx',mimeType:'application/octet-stream',buffer:await zip.generateAsync({type:'nodebuffer'})});
  await expect(page.locator('#fp-title-input')).toHaveValue('photo',{timeout:30_000});
  const sources=JSON.stringify(await docJSON(page)).match(/data:image\/png;base64,[A-Za-z0-9+/=]+/g)!;
  expect(sources.length).toBe(1);
  expect(sources[0].length).toBeGreaterThan(1_500_000);
  expect(sources[0].length).toBeLessThanOrEqual(3_500_000);
  expect(JSON.stringify(await docJSON(page))).toMatch(/"width":600,"height":450|"height":450,"width":600/);
  expect(asked.join()).toContain('Large pictures get fewer pixels');
});

test('rejects an oversized expanded package and an XML document type',async({page})=>{
  await blank(page);
  const zip=new JSZip();
  zip.file('word/document.xml',' '.repeat(13*1024*1024));
  await page.locator('#fp-import-input').setInputFiles({name:'expanded.docx',mimeType:'application/octet-stream',buffer:await zip.generateAsync({type:'nodebuffer',compression:'DEFLATE'})});
  await expect(page.getByText(/package is invalid or exceeds/)).toBeVisible();
  zip.file('word/document.xml','<!DOCTYPE document><w:document xmlns:w="'+word+'"><w:body/></w:document>');
  await page.locator('#fp-import-input').setInputFiles({name:'doctype.docx',mimeType:'application/octet-stream',buffer:await zip.generateAsync({type:'nodebuffer'})});
  await expect(page.getByText(/XML document types or entities/)).toBeVisible();
});

test('PDF download has the highlight of text',async({page})=>{
  await blank(page);
  await page.keyboard.insertText('plain marked plain');
  // Firefox gives no data to a simulated paste.
  await page.evaluate(()=>{
    const {view}=(window as unknown as {fpDocs:{editor:{view:import('prosemirror-view').EditorView}}}).fpDocs.editor;
    view.dispatch(view.state.tr.addMark(7,13,view.state.schema.marks.highlight.create({color:'#ff00ff'})));
  });
  await expect(page.locator('.fp-highlight')).toHaveText('marked');
  page.on('dialog',dialog=>dialog.accept());
  const downloading=page.waitForEvent('download');
  await menu(page,'File','Download','PDF document (.pdf)');
  const bytes=await readFile((await (await downloading).path())!);
  const fills:number[][]=[];
  for(let at=bytes.indexOf('stream\n');at>=0;at=bytes.indexOf('stream\n',at+1)) {
    let drawing='';
    try { drawing=inflateSync(bytes.subarray(at+7)).toString('latin1'); } catch { continue; }
    for(const [,color] of drawing.matchAll(/([\d.]+ [\d.]+ [\d.]+) rg\n[^\n]* re\nf/g)) fills.push(color.split(' ').map(Number));
  }
  expect(fills).toContainEqual([1,0,1]);
});

test('a refused PDF download names its reason until it is closed',async({page})=>{
  await blank(page);
  page.on('dialog',dialog=>dialog.accept());
  const message=page.locator('.fp-toast.is-error');
  const refused=async(reason:string)=>{
    await menu(page,'File','Download','PDF document (.pdf)');
    await expect(message).toHaveText(['The PDF was not downloaded, because the document has '+reason+'. Use File → Print and select Save as PDF.']);
  };
  await page.keyboard.insertText('Dvořák');
  await refused('the character “ř”, which the fonts of the PDF do not contain');
  // Other messages close after 4 seconds.
  await page.waitForTimeout(4500);
  await expect(message).toHaveCount(1);
  await refused('the character “ř”, which the fonts of the PDF do not contain');
  await page.locator('.fp-editor').press('Enter');
  await menu(page,'Insert','Horizontal line');
  await refused('a horizontal line');
  await message.getByRole('button',{name:'Dismiss'}).click();
  await expect(message).toHaveCount(0);
});

/** The drawing instructions of a PDF. */
async function drawnPdf(page:Page) {
  page.on('dialog',dialog=>dialog.accept());
  const downloading=page.waitForEvent('download');
  await menu(page,'File','Download','PDF document (.pdf)');
  const bytes=await readFile((await (await downloading).path())!);
  let drawing='';
  for(let at=bytes.indexOf('stream\n');at>=0;at=bytes.indexOf('stream\n',at+1)) {
    try { drawing+=inflateSync(bytes.subarray(at+7)).toString('latin1'); } catch { continue; }
  }
  return drawing;
}

test('PDF download has the numbers and bullets of lists',async({page})=>{
  await blank(page);
  await page.evaluate(()=>{
    const {view}=(window as unknown as {fpDocs:{editor:{view:import('prosemirror-view').EditorView}}}).fpDocs.editor;
    const item=(text:string,...more:object[])=>({type:'list_item',content:[{type:'paragraph',content:[{type:'text',text}]},...more]});
    const list=(type:string,attrs:object,...content:object[])=>({type,attrs,content});
    const nodes=[list('ordered_list',{order:9},item('nine'),item('ten',list('ordered_list',{},item('letter'),item('letter two')))),
      list('ordered_list',{listStyle:'upper-roman',order:1998},item('year')),list('bullet_list',{listStyle:'dash'},item('dash')),
      ...['disc','arrow','star','check'].map(listStyle=>list('bullet_list',{listStyle},item(listStyle)))];
    view.dispatch(view.state.tr.replaceWith(0,view.state.doc.content.size,nodes.map(node=>view.state.schema.nodeFromJSON(node))));
  });
  const drawing=await drawnPdf(page);
  expect([...drawing.matchAll(/\((.*)\) Tj/g)].map(([,text])=>text)).toEqual(
    ['9.','10.','a.','b.','MCMXCVIII.','\x96','nine','ten','letter','letter two','year','dash','disc','arrow','star','check']);
  // The bullet, the arrow and the star are filled shapes, the box has a line too.
  expect(drawing.match(/^f$/gm)).toHaveLength(3);
  expect(drawing.match(/^B$/gm)).toHaveLength(1);
});

test('PDF download counts the items of a list over several pages',async({page})=>{
  await blank(page);
  await page.evaluate(()=>{
    const {view}=(window as unknown as {fpDocs:{editor:{view:import('prosemirror-view').EditorView}}}).fpDocs.editor;
    const items=Array.from({length:130},(_,index)=>({type:'list_item',content:[{type:'paragraph',content:[{type:'text',text:'Item '+(index+1)}]}]}));
    view.dispatch(view.state.tr.replaceWith(0,view.state.doc.content.size,view.state.schema.nodeFromJSON({type:'ordered_list',content:items})));
  });
  await expect(page.locator('.fp-page')).toHaveCount(3);
  const numbers=[...(await drawnPdf(page)).matchAll(/\((\d+)\.\) Tj/g)].map(([,number])=>Number(number));
  expect(numbers).toEqual(Array.from({length:130},(_,index)=>index+1));
});

test('PDF download has the text of a document that is only open for reading',async({page})=>{
  await blank(page);
  await page.keyboard.insertText('Exported PDF proof');
  await page.evaluate(()=>{(window as unknown as {fpDocs:{mode:string}}).fpDocs.mode='viewing';});
  await expect(page.locator('.fp-editor')).toHaveAttribute('contenteditable','false');
  expect(await drawnPdf(page)).toContain('(Exported PDF proof)');
});

test('PDF download has the header row of a table on each of its pages',async({page})=>{
  await blank(page);
  await page.evaluate(()=>{
    const {view}=(window as unknown as {fpDocs:{editor:{view:import('prosemirror-view').EditorView}}}).fpDocs.editor;
    const row=(type:string,text:string)=>({type:'table_row',content:[{type,content:[{type:'paragraph',content:[{type:'text',text}]}]}]});
    const rows=Array.from({length:70},(_,index)=>index?row('table_cell','Row '+index):row('table_header','Column'));
    view.dispatch(view.state.tr.replaceWith(0,view.state.doc.content.size,view.state.schema.nodeFromJSON({type:'table',content:rows})));
  });
  await expect(page.locator('.fp-page')).toHaveCount(3);
  await expect(page.locator('.fp-table-continued')).toHaveCount(2);
  expect((await drawnPdf(page)).match(/\(Column\)|\(Row 69\)/g)).toHaveLength(4);
});

test('PDF download contains the actual document and does not invoke print',async({page})=>{
  await blank(page);
  await page.keyboard.insertText('Exported PDF proof');
  page.on('dialog',dialog=>dialog.accept());
  await page.evaluate(()=>{window.print=()=>document.body.setAttribute('data-print-requested','yes');});
  const downloading=page.waitForEvent('download');
  await menu(page,'File','Download','PDF document (.pdf)');
  const asset=await downloading;
  const bytes=await readFile((await asset.path())!);
  expect(asset.suggestedFilename()).toMatch(/\.pdf$/);
  expect(bytes.subarray(0,5).toString()).toBe('%PDF-');
  expect(bytes.toString('latin1')).toContain('/MediaBox [0 0 612. 792.]');
  await expect(page.locator('body')).not.toHaveAttribute('data-print-requested','yes');
});

for(const kind of ['docx','odt'] as const){
  test(kind+' imports independent LibreOffice Writer correspondence',async({page})=>{
    await blank(page);
    page.on('dialog',dialog=>dialog.accept());
    await page.locator('#fp-import-input').setInputFiles(join('tests','fixtures','office','letter.'+kind));
    const editor=page.locator('.fp-editor');
    await expect(editor.getByText('Supplier renewal')).toBeVisible();
    await expect(editor.locator('strong').getByText('Procurement team')).toBeVisible();
    await expect(editor.locator('em').getByText('proposed rates')).toBeVisible();
    expect((await docJSON(page)).content[0].attrs.style).toBe('h1');
  });
}

for(const kind of ['docx','odt'] as const){
  test(kind+' preserves inline photos, numbered lists, page settings and simple page fields',async({page})=>{
    await blank(page);
    page.on('dialog',dialog=>dialog.accept());
    const image=await page.evaluate(()=>{
      const canvas=document.createElement('canvas');
      canvas.width=24;
      canvas.height=12;
      const context=canvas.getContext('2d')!;
      context.fillStyle='#125b50';
      context.fillRect(0,0,24,12);
      return canvas.toDataURL('image/png');
    });
    const data={format:'fuzzypeanut-document',formatVersion:1,title:'Image-heavy report',content:{
      type:'doc',
      attrs:{page:{size:'a4',orientation:'landscape',margins:{left:72,right:48,top:64,bottom:56},color:'#ffffff'},
        headerFooter:{header:{center:'Image report'},footer:{right:'Page {page} of {pages}'}}},
      content:[
        {type:'paragraph',content:[{type:'image',attrs:{src:image,alt:'Color swatch',width:120,height:60,wrap:'inline'}}]},
        ...['left','right','block'].map(wrap=>({type:'paragraph',content:[{type:'image',attrs:{src:image,alt:'Wrapped '+wrap,width:100,height:50,wrap}},
          {type:'text',text:'Text next to the illustration.',marks:[{type:'fontFamily',attrs:{family:'Liberation Serif'}}]}]})),
        {type:'ordered_list',attrs:{order:3},content:[{type:'list_item',content:[{type:'paragraph',content:[{type:'text',text:'Read the report',marks:[{type:'link',attrs:{href:'https://example.org/report'}},{type:'bold'}]}]}]}]},
      ],
    }};
    await page.locator('#fp-import-input').setInputFiles({name:'report.fpdoc',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(data))});
    await expect(page.locator('.fp-editor img.fp-img').first()).toHaveAttribute('alt','Color swatch');
    const downloading=page.waitForEvent('download');
    await menu(page,'File','Download',kind==='docx'?'Word document (.docx)':'OpenDocument text (.odt)');
    const buffer=await readFile((await (await downloading).path())!);
    await page.locator('#fp-import-input').setInputFiles({name:'round-trip-images.'+kind,mimeType:'application/octet-stream',buffer});
    await expect(page.locator('#fp-title-input')).toHaveValue('round-trip-images');
    const actual=await docJSON(page);
    expect(actual.attrs.page).toMatchObject({orientation:'landscape',size:'a4',margins:data.content.attrs.page.margins});
    expect(actual.attrs.headerFooter).toMatchObject(data.content.attrs.headerFooter);
    expect(actual.content[1].content[0].attrs.wrap).toBe('left');
    expect(actual.content[2].content[0].attrs.wrap).toBe('right');
    expect(actual.content[3].content[0].attrs).toMatchObject({wrap:'block',alt:'Wrapped block',width:100,height:50});
    expect(actual.content[1].content[1].marks).toContainEqual({type:'fontFamily',attrs:{family:'Liberation Serif'}});
    if(process.env.OFFICE_OUTPUT) await writeFile(join(process.env.OFFICE_OUTPUT,'layout.'+kind),buffer);
    expect(actual.content[0].content[0].attrs).toMatchObject({alt:'Color swatch',width:120,height:60});
    await expect(page.locator('.fp-editor ol')).toHaveAttribute('start','3');
    await expect(page.locator('.fp-editor a')).toHaveAttribute('href','https://example.org/report');
  });
}

for (const kind of ['docx','odt'] as const) {
  test(kind+' round trips a selected review comment', async ({page})=>{
    await blank(page);
    const content={type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'Review this wording'}]}]};
    const comments=[{id:'c0123456789abcdef',quote:'this',anchor:{from:8,to:12},authorId:'someone',authorName:'A. Example',body:'Check this figure.',createdAt:1733000000000,resolved:true,replies:[{id:'r0123456789abcdef',authorId:'other',authorName:'B. Reader',body:'Confirmed.',createdAt:1733000000100}]}];
    const bundle={format:'fuzzypeanut-document',formatVersion:1,title:'Review copy',content,comments};
    await page.locator('#fp-import-input').setInputFiles({name:'review.fpdoc',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(bundle))});
    await expect(page.locator('#fp-title-input')).toHaveValue('Review copy');
    page.on('dialog',dialog=>dialog.accept());
    const downloading=page.waitForEvent('download');
    await menu(page,'File','Download',kind==='docx'?'Word document (.docx)':'OpenDocument text (.odt)');
    const bytes=await readFile((await (await downloading).path())!);
    await page.locator('#fp-import-input').setInputFiles({name:'review-output.'+kind,mimeType:'application/octet-stream',buffer:bytes});
    await expect(page.locator('#fp-title-input')).toHaveValue('review-output');
    expect((await docJSON(page)).content[0].content.map((node:{text:string})=>node.text).join('')).toBe('Review this wording');
    const native=page.waitForEvent('download');
    await menu(page,'File','Download','FuzzyPeanut document (.fpdoc)');
    const reopened=JSON.parse(await readFile((await (await native).path())!,'utf8'));
    expect(reopened.comments[0]).toMatchObject({quote:'this',anchor:{from:8,to:12}});
    expect(reopened.comments[0].body).toContain('A. Example');
    expect(reopened.comments[0].body).toContain('Check this figure.');
    expect(reopened.comments[0].resolved).toBe(true);
    expect(reopened.comments[0].replies).toHaveLength(1);
    expect(reopened.comments[0].replies[0].body).toContain('Confirmed.');
    expect(reopened.comments[0].replies[0].body).toContain('B. Reader');
    if(process.env.OFFICE_OUTPUT) await writeFile(join(process.env.OFFICE_OUTPUT,'threads.'+kind),bytes);
  });
}

test('Word preserves pending insertions and deletions through editable export',async({page})=>{
  await blank(page);
  const zip=new JSZip();
  zip.file('word/document.xml','<w:document xmlns:w="'+word+'"><w:body><w:p><w:del w:id="1" w:author="Reviewer"><w:r><w:delText>Previous text</w:delText></w:r></w:del><w:ins w:id="2" w:author="Reviewer"><w:r><w:t>Revised text</w:t></w:r></w:ins></w:p></w:body></w:document>');
  const file={name:'tracked.docx',mimeType:'application/octet-stream',buffer:await zip.generateAsync({type:'nodebuffer'})};
  page.on('dialog',async dialog=>{
    expect(dialog.message()).toContain('Pending Word text changes remain editable');
    await dialog.accept();
  });
  await page.locator('#fp-import-input').setInputFiles(file);
  await expect(page.locator('.fp-review-deletion')).toHaveText('Previous text');
  await expect(page.locator('.fp-review-insertion')).toHaveText('Revised text');
  const downloading=page.waitForEvent('download');
  await menu(page,'File','Download','Word document (.docx)');
  const asset=await downloading;
  if(process.env.OFFICE_OUTPUT) await asset.saveAs(join(process.env.OFFICE_OUTPUT,'review.docx'));
  const bytes=await readFile((await asset.path())!);
  const source=await (await JSZip.loadAsync(bytes)).file('word/document.xml')!.async('text');
  expect(source).toContain('<w:delText xml:space="preserve">Previous text</w:delText>');
  await page.locator('#fp-import-input').setInputFiles({...file,name:'tracked-roundtrip.docx',buffer:bytes});
  await expect(page.locator('#fp-title-input')).toHaveValue('tracked-roundtrip');
  await expect(page.locator('.fp-review-insertion')).toHaveText('Revised text');
  await expect(page.locator('.fp-review-deletion')).toHaveText('Previous text');
});

test('Word tracked moves open as a paired deletion and insertion',async({page})=>{
  await blank(page);
  const range=(tag:string,id:number)=>'<w:'+tag+'RangeStart w:id="'+id+'" w:name="move1" w:author="Reviewer"/>';
  const zip=new JSZip();
  zip.file('word/document.xml','<w:document xmlns:w="'+word+'"><w:body>'
    +'<w:p>'+range('moveFrom',1)+'<w:moveFrom w:id="2" w:author="Reviewer" w:date="2025-06-12T12:00:00Z"><w:r><w:t>Moved clause. </w:t></w:r></w:moveFrom><w:moveFromRangeEnd w:id="1"/><w:r><w:t>First.</w:t></w:r></w:p>'
    +'<w:p><w:r><w:t xml:space="preserve">Second. </w:t></w:r>'+range('moveTo',3)+'<w:moveTo w:id="4" w:author="Reviewer" w:date="2025-06-12T12:00:00Z"><w:r><w:t>Moved clause.</w:t></w:r></w:moveTo><w:moveToRangeEnd w:id="3"/></w:p>'
    +'</w:body></w:document>');
  const buffer=await zip.generateAsync({type:'nodebuffer'});
  const messages:string[]=[];
  page.on('dialog',async dialog=>{messages.push(dialog.message());await dialog.accept();});
  const outcomes={true:['First.','Second. Moved clause.'],false:['Moved clause. First.','Second. ']};
  for(const accept of [true,false]) {
    const picker=page.locator('#fp-import-input');
    await picker.setInputFiles({name:'move-'+accept+'.docx',mimeType:'application/octet-stream',buffer});
    await expect(page.locator('#fp-title-input')).toHaveValue('move-'+accept);
    await expect(page.locator('.fp-review-deletion')).toHaveText('Moved clause. ');
    await expect(page.locator('.fp-review-insertion')).toHaveText('Moved clause.');
    const downloading=page.waitForEvent('download');
    await menu(page,'File','Download','Word document (.docx)');
    const saved=await JSZip.loadAsync(await readFile((await (await downloading).path())!));
    const source=await saved.file('word/document.xml')!.async('text');
    expect(source).toMatch(/<w:del [^>]*w:author="Reviewer"/);
    expect(source).toMatch(/<w:ins [^>]*w:author="Reviewer"/);
    await page.evaluate(value=>(window as any).fpDocs.resolveChange(value),accept);
    const paragraphs=(await docJSON(page)).content.map((p:any)=>(p.content??[]).map((t:any)=>t.text).join(''));
    expect(paragraphs).toEqual(outcomes[accept?'true':'false']);
  }
  expect(messages.some(message=>message.includes('A tracked move opens as a separate deletion and insertion'))).toBe(true);
});

test('OpenDocument tracks changes through export and offers exact source recovery when canceled',async({page})=>{
  await blank(page);
  const zip=new JSZip();
  zip.file('mimetype','application/vnd.oasis.opendocument.text',{compression:'STORE'});
  zip.file('content.xml','<office:document-content xmlns:office="'+office+'" xmlns:text="'+text+'" xmlns:dc="http://purl.org/dc/elements/1.1/"><office:body><office:text><text:tracked-changes text:track-changes="false"><text:changed-region text:id="d1"><text:deletion><office:change-info><dc:creator>Reviewer</dc:creator><dc:date>2025-06-12T12:00:00Z</dc:date></office:change-info><text:p>Previous text</text:p></text:deletion></text:changed-region><text:changed-region text:id="i1"><text:insertion><office:change-info><dc:creator>Reviewer</dc:creator><dc:date>2025-06-12T12:00:00Z</dc:date></office:change-info></text:insertion></text:changed-region></text:tracked-changes><text:p><text:change text:change-id="d1"/><text:change-start text:change-id="i1"/>Revised text<text:change-end text:change-id="i1"/></text:p></office:text></office:body></office:document-content>');
  const buffer=await zip.generateAsync({type:'nodebuffer'});
  const file={name:'tracked.odt',mimeType:'application/octet-stream',buffer};
  let approve=false;
  page.on('dialog',async dialog=>{
    expect(dialog.message()).toContain('Pending OpenDocument text changes remain editable');
    if(approve) await dialog.accept();
    else await dialog.dismiss();
  });
  await page.locator('#fp-import-input').setInputFiles(file);
  const downloading=page.waitForEvent('download');
  await page.getByRole('button',{name:'Download original'}).click();
  expect(await readFile((await (await downloading).path())!)).toEqual(buffer);
  approve=true;
  await page.locator('#fp-import-input').setInputFiles(file);
  await expect(page.locator('.fp-review-insertion')).toHaveText('Revised text');
  await expect(page.locator('.fp-review-deletion')).toHaveText('Previous text');
  const exporting=page.waitForEvent('download');
  await menu(page,'File','Download','OpenDocument text (.odt)');
  const asset=await exporting;
  if(process.env.OFFICE_OUTPUT) await asset.saveAs(join(process.env.OFFICE_OUTPUT,'review.odt'));
  const bytes=await readFile((await asset.path())!);
  await page.locator('#fp-import-input').setInputFiles({...file,name:'tracked-roundtrip.odt',buffer:bytes});
  await expect(page.locator('#fp-title-input')).toHaveValue('tracked-roundtrip');
  await expect(page.locator('.fp-review-insertion')).toHaveText('Revised text');
  await expect(page.locator('.fp-review-deletion')).toHaveText('Previous text');
});

for (const kind of ['docx','odt'] as const) {
  test(kind+' imports pending changes reserialized by independent Writer',async({page})=>{
    await blank(page);
    page.on('dialog',dialog=>dialog.accept());
    await page.locator('#fp-import-input').setInputFiles(join('tests','fixtures','office','tracked-writer.'+kind));
    await expect(page.locator('.fp-review-deletion')).toHaveText('Previous text');
    await expect(page.locator('.fp-review-insertion')).toHaveText('Revised text');
    await expect(page.getByRole('complementary',{name:'Review changes'})).toBeVisible();
  });
}

test('OpenDocument export refuses undated revisions that Writer would flatten',async({page})=>{
  await blank(page);
  const zip=new JSZip();
  zip.file('word/document.xml','<w:document xmlns:w="'+word+'"><w:body><w:p><w:ins w:id="1"><w:r><w:t>Undated change</w:t></w:r></w:ins></w:p></w:body></w:document>');
  page.on('dialog',dialog=>dialog.accept());
  await page.locator('#fp-import-input').setInputFiles({name:'undated.docx',mimeType:'application/octet-stream',buffer:await zip.generateAsync({type:'nodebuffer'})});
  await expect(page.locator('.fp-review-insertion')).toHaveText('Undated change');
  await menu(page,'File','Download','OpenDocument text (.odt)');
  await expect(page.getByText(/OpenDocument export requires dated tracked changes/)).toBeVisible();
  await expect(page.locator('.fp-review-insertion')).toHaveText('Undated change');
});

for (const kind of ['docx','odt'] as const) {
  test(kind+' keeps mixed paper geometry and one tracked decision across formatting runs',async({page})=>{
    await blank(page);
    page.on('dialog',dialog=>dialog.accept());
    const section={size:'a4',orientation:'landscape',margins:{top:48,right:54,bottom:60,left:36},color:'#ffffff'};
    const review={type:'reviewChange',attrs:{id:'s0123456789abcdef',actor:'editor',kind:'insertion',time:1733000000000,source:'Reviewer'}};
    const content={type:'doc',content:[
      {type:'paragraph',content:[{type:'text',text:'Contract and terms'}]},
      {type:'page_break',attrs:{section}},
      {type:'paragraph',content:[{type:'text',text:'Schedule ',marks:[review]},
        {type:'text',text:'A',marks:[review,{type:'bold'}]}]},
    ]};
    const bundle={format:'fuzzypeanut-document',formatVersion:1,title:'Contract',content,comments:[]};
    await page.locator('#fp-import-input').setInputFiles({name:'contract.fpdoc',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(bundle))});
    await expect(page.locator('#fp-title-input')).toHaveValue('Contract');
    const download=page.waitForEvent('download');
    await menu(page,'File','Download',kind==='docx'?'Word document (.docx)':'OpenDocument text (.odt)');
    const bytes=await readFile((await (await download).path())!);
    if(process.env.OFFICE_OUTPUT) await writeFile(join(process.env.OFFICE_OUTPUT,'sections.'+kind),bytes);
    await page.locator('#fp-import-input').setInputFiles({name:'sections.'+kind,mimeType:'application/octet-stream',buffer:bytes});
    await expect(page.locator('#fp-title-input')).toHaveValue('sections');
    const actual=await docJSON(page);
    expect(actual.content[1].attrs.section).toMatchObject(section);
    const ids=actual.content[2].content.map((node:{marks:{type:string;attrs:{id:string}}[]})=>node.marks.find(mark=>mark.type==='reviewChange')?.attrs.id);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBe(ids[0]);
    await expect(page.locator('.fp-page')).toHaveCount(2);
    const widths=await page.locator('.fp-page').evaluateAll(els=>els.map(el=>el.getBoundingClientRect().width));
    expect(widths[1]).toBeGreaterThan(widths[0]);
  });
}

for (const kind of ['docx','odt'] as const) {
  test(kind+' keeps vertically merged cells together across a long table',async({page})=>{
    await blank(page);
    page.on('dialog',dialog=>dialog.accept());
    const cell=(text:string,rowspan=1)=>({type:'table_cell',attrs:{rowspan},content:[{type:'paragraph',content:[{type:'text',text}]}]});
    const rows=Array.from({length:64},(_,i)=>({type:'table_row',content:[
      ...(i%2===0?[cell('Group '+(i/2+1),2)]:[]),cell('Line '+(i+1)),
    ]}));
    rows.unshift({type:'table_row',content:['Group','Line'].map(title=>({...cell(title),type:'table_header'}))});
    const content={type:'doc',content:[{type:'table',content:rows}]};
    const bundle={format:'fuzzypeanut-document',formatVersion:1,title:'Table',content,comments:[]};
    await page.locator('#fp-import-input').setInputFiles({name:'table.fpdoc',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(bundle))});
    await expect(page.locator('#fp-title-input')).toHaveValue('Table');
    const download=page.waitForEvent('download');
    await menu(page,'File','Download',kind==='docx'?'Word document (.docx)':'OpenDocument text (.odt)');
    const bytes=await readFile((await (await download).path())!);
    if(process.env.OFFICE_OUTPUT) await writeFile(join(process.env.OFFICE_OUTPUT,'merged.'+kind),bytes);
    await page.locator('#fp-import-input').setInputFiles({name:'merged.'+kind,mimeType:'application/octet-stream',buffer:bytes});
    await expect(page.locator('#fp-title-input')).toHaveValue('merged');
    const table=(await docJSON(page)).content[0];
    expect(table.content).toHaveLength(65);
    expect(table.content[1].content[0].attrs.rowspan).toBe(2);
    await expect(page.locator('.fp-table-page-spacer').first()).toBeAttached();
    for (const spacer of await page.locator('.fp-table-page-spacer').all()) {
      expect(await spacer.evaluate(row=>row.nextElementSibling?.classList.contains('fp-table-continued'))).toBe(true);
      expect(await spacer.evaluate(row=>row.nextElementSibling?.nextElementSibling?.querySelector('td')?.rowSpan)).toBe(2);
    }
  });
}

for(const kind of ['docx','odt'] as const) {
  test(kind+' round trips reversible character formatting and paragraph boundaries',async({page})=>{
    await blank(page);
    page.on('dialog',dialog=>dialog.accept());
    const change=(id:string,kind:string)=>({id:'s'+id.repeat(16),kind,actor:'editor',time:1733000000000,source:'Reviewer'});
    const marks=[{type:'bold'},{type:'reviewChange',attrs:{...change('a','formatting'),before:[{type:'italic'}]}}];
    const content={type:'doc',content:[
      {type:'paragraph',attrs:{breakChange:change('b','insertion')},content:[{type:'text',text:'One',marks}]},
      {type:'paragraph',attrs:{breakChange:change('c','deletion')},content:[{type:'text',text:'Two'}]},
      {type:'paragraph',content:[{type:'text',text:'Three'}]},
    ]};
    const bundle={format:'fuzzypeanut-document',formatVersion:1,title:'Changes',content,comments:[]};
    await page.locator('#fp-import-input').setInputFiles({name:'changes.fpdoc',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(bundle))});
    await expect(page.locator('#fp-title-input')).toHaveValue('Changes');
    const download=page.waitForEvent('download');
    await menu(page,'File','Download',kind==='docx'?'Word document (.docx)':'OpenDocument text (.odt)');
    const bytes=await readFile((await (await download).path())!);
    if(process.env.OFFICE_OUTPUT) await writeFile(join(process.env.OFFICE_OUTPUT,'changes.'+kind),bytes);
    for (const accept of [true,false]) {
      await page.locator('#fp-import-input').setInputFiles({name:'changes-'+accept+'.'+kind,mimeType:'application/octet-stream',buffer:bytes});
      await expect(page.locator('#fp-title-input')).toHaveValue('changes-'+accept);
      const reopened=await docJSON(page);
      expect(reopened.content[0].attrs.breakChange.kind).toBe('insertion');
      expect(reopened.content[1].attrs.breakChange.kind).toBe('deletion');
      await page.evaluate(value=>(window as any).fpDocs.resolveChange(value),accept);
      const actual=await docJSON(page);
      expect(actual.content).toHaveLength(2);
      expect(actual.content.map((p:any)=>p.content.map((t:any)=>t.text).join(''))).toEqual(accept?['One','TwoThree']:['OneTwo','Three']);
      expect(actual.content[0].content[0].marks).toContainEqual({type:accept?'bold':'italic'});
    }
  });
}

for(const operation of ['ins','del','format']) {
  test('Writer ODT imports '+operation+' with valid review actions',async({page})=>{
    await blank(page);
    page.on('dialog',dialog=>dialog.accept());
    await page.locator('#fp-import-input').setInputFiles(join('tests','fixtures','office','writer-'+operation+'.odt'));
    await expect(page.locator('#fp-title-input')).toHaveValue('writer-'+operation);
    const doc=await docJSON(page);
    if(operation==='format'){
      await expect(page.getByText(/Original formatting unavailable/)).toBeVisible();
      await expect(page.getByRole('button',{name:'Reject',exact:true})).toBeDisabled();
      await page.evaluate(()=>(window as any).fpDocs.resolveChange(true));
      expect((await docJSON(page)).content[0].content[0].marks).toContainEqual({type:'bold'});
    } else {
      expect(doc.content[0].attrs.breakChange.kind).toBe(operation==='ins'?'insertion':'deletion');
      await page.evaluate(value=>(window as any).fpDocs.resolveChange(value),operation==='del');
      expect((await docJSON(page)).content[0].content[0].text).toBe('FirstSecond');
    }
  });
}

test('Word preserves pending table row insertions and deletions as editable decisions',async({page})=>{
  await blank(page);
  page.on('dialog',dialog=>dialog.accept());
  const dialogs:string[]=[];
  page.on('dialog',dialog=>{dialogs.push(dialog.message());});
  const rows=['Kept','Inserted','Deleted'].map((text,index)=>({
    type:'table_row',
    attrs:{rowChange:index?{id:'s'+String(index).repeat(16),actor:'reviewer',kind:index===1?'insertion':'deletion',time:1733000000000}:null},
    content:[{type:'table_cell',content:[{type:'paragraph',content:[{type:'text',text}]}]}],
  }));
  const content={type:'doc',content:[{type:'table',content:rows}]};
  const bundle={format:'fuzzypeanut-document',formatVersion:1,title:'Rows',content,comments:[]};
  const picker=page.locator('#fp-import-input');
  await picker.setInputFiles({name:'rows.fpdoc',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(bundle))});
  await expect(page.locator('#fp-title-input')).toHaveValue('Rows');
  const download=page.waitForEvent('download');
  await menu(page,'File','Download','Word document (.docx)');
  const buffer=await readFile((await (await download).path())!);
  expect(dialogs.some(text=>text.includes('discard pending table row decisions'))).toBe(true);
  if(process.env.OFFICE_OUTPUT) await writeFile(join(process.env.OFFICE_OUTPUT,'rows.docx'),buffer);
  for(const accept of [true,false]){
    await picker.setInputFiles({name:'rows-'+accept+'.docx',mimeType:'application/octet-stream',buffer});
    await expect(page.locator('#fp-title-input')).toHaveValue('rows-'+accept);
    await expect(page.locator('.fp-review-row-insertion')).toHaveText('Inserted');
    await expect(page.locator('.fp-review-row-deletion')).toHaveText('Deleted');
    await page.evaluate(value=>(window as any).fpDocs.resolveChange(value),accept);
    await expect(page.locator('.fp-editor tr')).toHaveText(['Kept',accept?'Inserted':'Deleted']);
  }
});
