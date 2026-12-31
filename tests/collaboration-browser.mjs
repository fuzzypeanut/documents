import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { chromium, firefox } from 'playwright-core';

const origin = process.env.DOCUMENTS_APP_ORIGIN ?? 'https://fp-app.localhost:31443';
const organization = process.env.DOCUMENTS_ORGANIZATION ?? 'owner-documents';
const api = '/api/v1/plugins/org.fuzzypeanut.documents';
const workspace = origin + '/apps/' + organization + '/org.fuzzypeanut.documents';
const mode = process.argv[2] ?? 'run';
const chromiumOptions = {
  executablePath:process.env.PLAYWRIGHT_CHROMIUM,
  args:['--no-sandbox',`--host-resolver-rules=MAP fp-app.localhost:${new URL(origin).port} ${process.env.DOCUMENTS_APP_ADDRESS ?? '127.0.0.1:'+new URL(origin).port}`],
};
const inFirefox = process.env.DOCUMENTS_BROWSER === 'firefox';
const browser = inFirefox ? await firefox.launch() : await chromium.launch(chromiumOptions);
const credentials = index => readFile('/state/' + index + '.json','utf8').then(JSON.parse);
async function session(index) {
  const path='/state/session-' + index + '.json';
  const context=await browser.newContext({ignoreHTTPSErrors:true,...(mode==='login'?{}:{storageState:path})});
  const page=await context.newPage();
  await page.goto(origin);
  if (mode==='login') {
    const {login,password,code}=await credentials(index);
    const result=await page.evaluate(async data => (await fetch('/api/v1/auth/local/recover',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data),
    })).status,{login,password,code});
    assert.equal(result,200);
    await writeFile(path,JSON.stringify(await context.storageState()),{mode:0o600});
  }
  return page;
}

const call = (page,path,method='GET',body,revision,tenant=organization) => page.evaluate(async request => {
  const headers={'X-FP-Organization':request.organization};
  if (request.method!=='GET') headers['Idempotency-Key']=crypto.randomUUID();
  if (request.body) headers['Content-Type']='application/json';
  if (request.revision) headers['If-Match']='"'+request.revision+'"';
  const response=await fetch(request.path,{method:request.method,headers,body:request.body && JSON.stringify(request.body)});
  return {status:response.status,data:await response.json().catch(()=>null)};
},{path:api+path,method,body,revision,organization:tenant});

function payload(text) {
  return {title:'Collaboration qualification',content:{type:'doc',content:[{type:'paragraph',content:[{type:'text',text}]}]}};
}

const editor = page => page.locator('.fp-documents-host .fp-editor').first();
const opening = async (page,id) => {
  await page.goto(workspace+'/document/'+id);
  await editor(page).waitFor();
  await page.locator('.fp-loading').waitFor({state:'hidden'});
};
const pause = page => page.route('**/collaboration/**', route=>route.abort('internetdisconnected'));
const resume = page => page.unroute('**/collaboration/**');
const type = async (page,value) => {
  await page.bringToFront();
  await editor(page).locator('p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.type(value);
};
async function includes(page,values) {
  await page.waitForFunction(values => {
    const text=document.querySelector('.fp-documents-host .fp-editor')?.textContent ?? '';
    return values.every(value=>text.includes(value));
  },values,{timeout:20_000});
}

async function text(page,expected) {
  await page.waitForFunction(expected => document.querySelector('.fp-documents-host .fp-editor')?.textContent === expected,
    expected,{timeout:20_000});
}
const at = id => '/documents?id='+id;
const stream = id => '/collaboration/'+id;
// The group that Documents may use, with the second account as its member.
const group = await readFile('/state/group.json','utf8').then(JSON.parse).catch(()=>({id:'documents-review',name:'documents-review'}));
const peerId = async () => (await credentials(1)).actor;
const grant = async (page,id,role) => {
  const response=await call(page,'/sharing/'+id,'PUT',{role,recipient:await peerId()});
  assert.equal(response.status,200);
};
// Each paste goes to the real service. It must be stored, and both members go on editing.
async function paste() {
  const owner=await session(0), peer=await session(1);
  const pictures=await owner.evaluate(()=>{
    const draw=(width,height,noise=false)=>{
      const canvas=Object.assign(document.createElement('canvas'),{width,height}), context=canvas.getContext('2d');
      context.fillStyle='#cc0000';
      context.fillRect(0,0,width,height);
      if (noise) {
        const image=context.createImageData(width,height);
        for (let at=0;at<image.data.length;at++) image.data[at]=at%4===3?255:Math.random()*256;
        context.putImageData(image,0,0);
      }
      return canvas;
    };
    return {png:draw(40,20).toDataURL('image/png'),jpeg:draw(40,20).toDataURL('image/jpeg'),webp:draw(40,20).toDataURL('image/webp'),
      wide:draw(10_001,2).toDataURL('image/png'),photo:draw(1500,1100,true).toDataURL('image/jpeg',.9)};
  });
  pictures.gif='data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
  const link=(href,title='')=>`<p>see <a href="${href}" title="${title}">the link</a> end</p>`;
  const picture=(src,extra='')=>`<p>see <img src="${src}" alt="A picture" ${extra}> end</p>`;
  const without=text=>assert.doesNotMatch(text,/"type": ?"link"/);
  const drawn=text=>assert.equal(text.match(/data:image\/png;base64,iVBOR/g)?.length,1,'one picture as PNG');
  const leftOut=text=>assert.doesNotMatch(text,/data:image/);
  const cases=[
    ['a web address',link('https://example.org/a'),text=>assert.match(text,/https:\/\/example.org\/a/)],
    ['a scheme in capitals',link('HTTPS://example.org/a'),text=>assert.match(text,/https:\/\/example.org\/a/)],
    ['ftp:',link('ftp://example.org/a'),without],['file:',link('file:///C:/a.xlsx'),without],['another scheme',link('slack://channel'),without],
    ['a long address',link('https://example.org/'+'a'.repeat(2100)),without],
    ['a long title',link('https://example.org/a','é'.repeat(2000)),text=>assert.match(text,/https:\/\/example.org\/a/)],
    ['PNG',picture(pictures.png),drawn],['JPEG',picture(pictures.jpeg),drawn],['WebP',picture(pictures.webp),drawn],['GIF',picture(pictures.gif),drawn],
    ['a photo of many bytes',picture(pictures.photo),text=>{drawn(text);assert.match(text,/"width": ?1500/);}],
    ['a picture that is too wide',picture(pictures.wide),leftOut,'A picture was left out.'],
    ['a damaged picture',picture('data:image/png;base64,AAAA'),leftOut,'A picture was left out.'],
    ['sizes and wrap of a picture',picture(pictures.png,'width="20000" height="0.4" data-wrap="other"'),drawn],
    ['a comment mark','<p>see <span data-comment-id="c1">the comment</span> end</p>'],
    ['a list','<p>see</p><ol start="200000" data-style="a b"><li>one</li><li>end</li></ol>'],
    ['a table','<p>see</p><table><tr><td colspan="200" data-colwidth="20000">a</td></tr><tr><td rowspan="0">b</td><td>c</td></tr></table><p>end</p>'],
    ['deep lists','<p>see</p>'+'<ul><li>level'.repeat(30)+'</li></ul>'.repeat(30)+'<p>end</p>'],
  ];
  if (!inFirefox) cases.splice(2,0,['a relative address',link('/guide/page.html'),text=>assert.doesNotMatch(text,/"href": ?"\//)]); // A real copy has the whole address.
  const source=await owner.context().newPage();
  await source.route('https://source.test/**',route=>route.fulfill({contentType:'text/html; charset=utf-8',body:cases[Number(new URL(route.request().url()).pathname.slice(1))][1]}));
  const saved=page=>page.locator('.fp-documents-host header [role=status]',{hasText:/^\s*Saved\s*$/}).waitFor({timeout:20_000});
  // A copy that a member makes in a page, or the same content in an event. The browser changes some of a real copy, and Firefox ignores such an event.
  const real=async index=>{
    await source.bringToFront();
    await source.goto('https://source.test/'+index);
    await source.keyboard.press('Control+a');
    await source.keyboard.press('Control+c');
    await owner.bringToFront();
    await owner.keyboard.press('Control+v');
  };
  const event=index=>editor(owner).evaluate((node,html)=>{
    const data=new DataTransfer();
    data.setData('text/html',html);
    node.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
  },cases[index][1]);
  const start=async ()=>{
    const {data:{id}}=await call(owner,'/documents','POST',payload('Start'));
    await grant(owner,id,'editor');
    await opening(owner,id);
    await opening(peer,id);
    await type(owner,' before');
    await owner.keyboard.press('Enter');
    return id;
  };
  const finish=async (id,values)=>{
    await type(peer,' peer');
    await type(owner,' after');
    await includes(owner,values);
    await includes(peer,values);
    await saved(owner);
    const text=JSON.stringify((await call(peer,at(id))).data.content);
    for (const value of values) assert.ok(text.includes(value),value+' is stored');
    return text;
  };
  for (const [way,insert] of Object.entries(inFirefox?{real}:{real,event})) for (const [index,[name,,check,notice]] of cases.entries()) {
    try {
      const id=await start();
      await insert(index);
      await includes(owner,['see','end']);
      if (notice) await owner.locator('.fp-toasts',{hasText:notice}).waitFor();
      const text=await finish(id,['before','see','end','after','peer']);
      check?.(text);
      assert.equal(await editor(owner).getAttribute('contenteditable'),'true');
    } catch (error) { throw new Error(name+' ('+way+'): '+error.message,{cause:error}); }
  }
  console.log('PASS the service stores every paste, and both members go on editing: '+cases.length+' cases');

  // Formatting survives cut, copy, drag and a copy from a page, in what the service stores.
  {
    const run=(value,...marks)=>({type:'text',text:value,...(marks.length?{marks}:{})});
    const mark=(type,attrs)=>({type,...(attrs?{attrs}:{})});
    const paragraph=(attrs,...content)=>({type:'paragraph',attrs,content});
    const cell=(background,...content)=>({type:'table_cell',attrs:{background},content});
    const content={type:'doc',content:[
      paragraph({},run('Start')),
      paragraph({style:'h2',align:'center'},run('Heading')),
      paragraph({align:'justify',indent:36,firstIndent:18,rightIndent:9,lineHeight:1.5,spaceBefore:6,spaceAfter:12},
        run('red',mark('color',{color:'#d93025'}),mark('fontSize',{size:18})),run(' and '),run('georgia',mark('fontFamily',{family:'Georgia'})),
        run(' '),run('marked',mark('highlight',{color:'#b7e1cd'}),mark('bold')),run(' '),run('struck',mark('strike'),mark('underline'),mark('italic'))),
      {type:'bullet_list',attrs:{listStyle:'check'},content:[{type:'list_item',attrs:{checked:true},content:[paragraph({},run('ticked'))]},{type:'list_item',content:[paragraph({align:'right'},run('open'))]}]},
      {type:'table',content:[{type:'table_row',content:[cell('#ffeeaa',paragraph({align:'right'},run('one',mark('color',{color:'#1a73e8'})))),cell(null,paragraph({},run('two')))]}]},
      paragraph({},{type:'image',attrs:{src:pictures.png,alt:'Red',width:80,height:40}}),
      paragraph({},run('End')),
    ]};
    const create=async value=>(await call(owner,'/documents','POST',{...payload('Formatting'),content:value})).data.id;
    // Without the order of marks, which has no meaning.
    const plain=value=>Array.isArray(value)?value.map(plain):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a<b?-1:1)
      .map(([key,entry])=>[key,key==='marks'?plain(entry).sort((a,b)=>a.type<b.type?-1:1):plain(entry)])):value;
    const stored=async id=>plain((await call(owner,at(id))).data.content.content);
    const holds=async (id,test,what)=>{
      let now;
      for (let attempt=0;attempt<60;attempt++) {
        now=await stored(id);
        if (test(now)) return now;
        await new Promise(resolve=>setTimeout(resolve,250));
      }
      throw new Error(what+': '+JSON.stringify(now).replace(/data:image[^"]+/g,'PICTURE'));
    };
    const same=expected=>now=>JSON.stringify(now)===JSON.stringify(expected);
    const id=await create(content);
    await opening(owner,id);
    // One edit, so that the stored form has every default.
    await type(owner,'.');
    const before=await holds(id,now=>JSON.stringify(now).includes('Start.'),'an edit');
    await editor(owner).press('Control+a');
    await owner.keyboard.press('Control+x');
    await holds(id,now=>!JSON.stringify(now).includes('Heading'),'cut');
    await owner.keyboard.press('Control+v');
    await holds(id,same(before),'cut and paste in a document');
    await editor(owner).press('Control+a');
    await owner.keyboard.press('Control+c');
    const other=await create({type:'doc',content:[{type:'paragraph'}]});
    await opening(owner,other);
    await editor(owner).click();
    await owner.keyboard.press('Control+v');
    await holds(other,same(before),'copy and paste in another document');

    await owner.setViewportSize({width:1280,height:1100});
    const word=editor(owner).getByText('red',{exact:true}).last(), start=editor(owner).locator('p').first();
    await start.scrollIntoViewIfNeeded();
    await word.dblclick();
    const from=await word.boundingBox(), to=await start.boundingBox();
    await owner.mouse.move(from.x+from.width/2,from.y+from.height/2);
    // Sooner, it would be a third click.
    await owner.waitForTimeout(700);
    await owner.mouse.down();
    await owner.mouse.move(from.x+from.width/2+12,from.y+from.height/2+4,{steps:4});
    await owner.mouse.move(to.x+1,to.y+to.height/2,{steps:8});
    await owner.mouse.up();
    await holds(other,now=>now[0].content?.some(node=>node.text?.includes('red') && node.marks?.some(({type,attrs})=>type==='color' && attrs.color==='#d93025') &&
      node.marks.some(({type,attrs})=>type==='fontSize' && attrs.size===18)),'drag and drop');

    const page='<p>first</p><p style="text-align:right;margin-left:48px"><span style="color:Red;font-size:20px;font-family:Verdana">web</span> <b>bold</b></p><table><tr><td style="background-color:#ffff00">cell</td></tr></table><p>last</p>';
    await source.route('https://source.test/formatted',route=>route.fulfill({contentType:'text/html; charset=utf-8',body:page}));
    const web=await create({type:'doc',content:[{type:'paragraph'}]});
    await opening(owner,web);
    await source.bringToFront();
    await source.goto('https://source.test/formatted');
    await source.keyboard.press('Control+a');
    await source.keyboard.press('Control+c');
    await owner.bringToFront();
    await editor(owner).click();
    await owner.keyboard.press('Control+v');
    const pasted=JSON.stringify(await holds(web,now=>JSON.stringify(now).includes('last'),'a copy from a page'));
    for (const part of ['"align":"right"','"color":"#ff0000"','"size":15','"family":"Verdana"','"type":"bold"','"background":"#ffff00"']) assert.ok(pasted.includes(part),part+' in '+pasted);
    console.log('PASS cut, copy, drag and a copy from a page keep the formatting');
  }

  // Pictures that are too large for one request together come back with Undo, and from the version history.
  {
    const id=await start();
    await type(owner,' photos');
    for (let count=1;count<=2;count++) {
      await (inFirefox?real:event)(cases.findIndex(([name])=>name==='a photo of many bytes'));
      await owner.waitForFunction(count=>document.querySelectorAll('.fp-documents-host .fp-editor canvas[data-ready=true]').length===count,count,{timeout:20_000});
    }
    const pictures=async count=>{
      for (let attempt=0;attempt<80;attempt++) {
        const text=JSON.stringify((await call(peer,at(id))).data.content);
        if ((text.match(/data:image\/png;base64,iVBOR/g) ?? []).length===count) return text.length;
        await new Promise(resolve=>setTimeout(resolve,250));
      }
      throw new Error(count+' pictures are not stored');
    };
    assert.ok(await pictures(2)>4_000_000);
    // Undo joins changes that follow each other within half a second.
    await owner.waitForTimeout(1000);
    // Everything after the first word. In a document that is wholly empty, Undo also takes back what others typed there.
    await editor(owner).press('Control+Home');
    for (let letter=0;letter<5;letter++) await owner.keyboard.press('ArrowRight');
    await owner.keyboard.press('Control+Shift+End');
    await owner.keyboard.press('Delete');
    await pictures(0);
    await owner.keyboard.press('Control+z');
    await pictures(2);
    const shows=()=>peer.waitForFunction(()=>document.querySelectorAll('.fp-documents-host .fp-editor canvas[data-ready=true]').length===2,undefined,{timeout:20_000});
    await shows();
    // The other member goes on typing while the pictures leave and come back.
    for (const word of ['One.','Two.','Three.']) {
      await owner.keyboard.press('Control+Shift+z');
      await editor(peer).press('Control+Home');
      await peer.keyboard.insertText(word);
      await pictures(0);
      await owner.keyboard.press('Control+z');
      await pictures(2);
      await shows();
      await editor(peer).press('Control+End');
      await peer.keyboard.insertText(word);
    }
    // Every word is there twice for both. Beside the edge of the deleted part, its place depends on who was first.
    for (const page of [owner,peer]) await page.waitForFunction(()=>['One.','Two.','Three.'].every(word=>
      document.querySelector('.fp-documents-host .fp-editor').textContent.split(word).length===3),undefined,{timeout:20_000});
    // The history gets a version every five minutes, and before a large change such as this one.
    await owner.keyboard.press('Control+End');
    await owner.keyboard.insertText('long '.repeat(300));
    await includes(peer,['long '.repeat(300).trim()]);
    await editor(owner).press('Control+a');
    await owner.keyboard.press('Delete');
    await pictures(0);
    await saved(owner);
    await opening(owner,id);
    await owner.getByRole('button',{name:'Version history'}).click();
    const versions=(await call(owner,at(id)+'&history=true')).data.items;
    let earlier=-1;
    for (const [index,{version}] of versions.entries()) {
      const text=JSON.stringify((await call(owner,at(id)+'&revision='+version)).data.content);
      if (earlier<0 && text.match(/data:image\/png;base64,iVBOR/g)?.length===2) earlier=index;
    }
    assert.ok(earlier>=0,'a version has both pictures');
    await owner.locator('.rev-main').nth(earlier).click();
    await owner.waitForFunction(()=>document.querySelectorAll('.preview-page canvas[data-ready=true]').length===2,undefined,{timeout:20_000});
    await owner.getByRole('button',{name:/^Restore/}).first().click();
    await pictures(2);
    await saved(owner);
    console.log('PASS large pictures come back together with Undo, and from the version history');
  }

  // The same with neighboring pictures of another application, while the other member types around them.
  {
    const id=await start();
    const noise=await owner.evaluate(()=>['A','B'].map(()=>{
      const canvas=Object.assign(document.createElement('canvas'),{width:860,height:620}), context=canvas.getContext('2d');
      const image=context.createImageData(860,620);
      for (let at=0;at<image.data.length;at++) image.data[at]=at%4===3?255:Math.random()*256;
      context.putImageData(image,0,0);
      return canvas.toDataURL('image/png');
    }));
    assert.ok(noise[0].length+noise[1].length>4_000_000);
    const count=async expected=>{
      for (let attempt=0;attempt<80;attempt++) {
        const text=JSON.stringify((await call(peer,at(id))).data.content);
        if (noise.filter(src=>text.includes(src.slice(src.indexOf(',')+1))).length===expected) return;
        await new Promise(resolve=>setTimeout(resolve,250));
      }
      throw new Error(expected+' inserted pictures are not stored');
    };
    for (const [index,src] of noise.entries()) {
      const element={provider:'org.example.sheets',source:'Sheets',reference:'chart-'+index,alt:'Chart',name:'Costs',takenAt:'2026-12-30T10:00:00.000Z',picture:{png:'',width:860,height:620,scale:1}};
      cases.push(['inserted picture',`<div data-fp-content='${JSON.stringify(element)}'><img src="${src}" alt="Chart"></div>`]);
      await (inFirefox?real:event)(cases.length-1);
      await count(index+1);
    }
    // From the end of the first paragraph to the end of the last one. The other member writes before that.
    await owner.keyboard.type('Last');
    await owner.waitForTimeout(1000);
    await editor(owner).locator('p').first().click();
    await owner.keyboard.press('End');
    await owner.keyboard.press('Control+Shift+End');
    await owner.keyboard.press('Delete');
    await count(0);
    await owner.keyboard.press('Control+z');
    await count(2);
    for (const word of ['One.','Two.','Three.']) {
      await owner.keyboard.press('Control+Shift+z');
      await editor(peer).press('Control+Home');
      await peer.keyboard.insertText(word);
      await count(0);
      await owner.keyboard.press('Control+z');
      await count(2);
    }
    for (const page of [owner,peer]) await includes(page,['Three.Two.One.Start before','Last']);
    await saved(owner);
    console.log('PASS large pictures of another application come back with Undo while another member types');
  }

  // Such an edit of many pictures goes out in several requests. The history has the state from before the first one, also
  // when the page closes at once.
  {
    const draw=(amount,side)=>owner.evaluate(([amount,side])=>Array.from({length:amount},()=>{
      const canvas=Object.assign(document.createElement('canvas'),{width:side,height:side}), context=canvas.getContext('2d'), image=context.createImageData(side,side);
      for (let at=0;at<image.data.length;at++) image.data[at]=at%4===3?255:Math.random()*256;
      context.putImageData(image,0,0);
      return canvas.toDataURL('image/png');
    }),[amount,side]);
    const count=text=>text.match(/data:image\/png;base64,iVBOR/g)?.length ?? 0;
    const content=async (id,query='')=>JSON.stringify((await call(peer,at(id)+query)).data.content);
    const stored=async (id,pictures)=>{
      for (let attempt=0;attempt<120;attempt++) {
        if (count(await content(id))===pictures) return;
        await new Promise(resolve=>setTimeout(resolve,250));
      }
      throw new Error(pictures+' pictures are not stored');
    };
    for (const [amount,restoring] of [[20,false],[20,true],[40,false],[40,true]]) {
      const paragraphs=(await draw(amount,amount===20?245:200)).map(src=>({type:'paragraph',content:[{type:'image',attrs:{src}}]})), half=amount/2;
      const id=(await call(owner,'/documents','POST',{title:'Many pictures',content:{type:'doc',content:paragraphs.slice(half)}})).data.id;
      // The first edit gets a copy of half of the pictures. The next regular copy is five minutes later.
      const {data:{collaborationVersion:version}}=await call(owner,at(id));
      assert.equal((await call(owner,stream(id),'POST',{version,schemaVersion:2,clientId:crypto.randomUUID(),
        steps:[{stepType:'replace',from:0,to:0,slice:{content:paragraphs.slice(0,half)}}]})).status,200);
      await grant(owner,id,'editor');
      assert.ok((await content(id)).length>4_500_000,'more than one request can bring back');
      await opening(owner,id);
      await editor(owner).press('Control+End');
      await owner.keyboard.type('new');
      await saved(owner);
      await (inFirefox?real:event)(cases.findIndex(([name])=>name==='PNG'));
      await stored(id,amount+1);
      await owner.waitForTimeout(1000);
      if (restoring) {
        await owner.getByRole('button',{name:'Version history'}).click();
        await owner.locator('.rev-main').last().click();
        await owner.getByRole('button',{name:/^Restore/}).first().click();
        await saved(owner);
        await stored(id,half);
      } else {
        await editor(owner).press('Control+a');
        await owner.keyboard.press('Delete');
        await stored(id,0);
      }
      await owner.goto(workspace);
      const versions=(await call(owner,at(id)+'&history=true')).data.items;
      const counts=[];
      for (const {version} of versions) counts.push(count(await content(id,'&revision='+version)));
      assert.ok(counts.includes(amount+1),'the history has all pictures, and not only '+counts);
      await opening(owner,id);
      // A page that closed before the last answer offers its draft.
      await owner.waitForTimeout(1000);
      const draft=owner.getByRole('dialog',{name:'Recover unsent edits?'});
      if (await draft.isVisible()) await draft.getByRole('button',{name:'Cancel'}).click();
      await owner.getByRole('button',{name:'Version history'}).click();
      await owner.locator('.rev-main').nth(counts.indexOf(amount+1)).click();
      await owner.waitForFunction(pictures=>document.querySelectorAll('.preview-page canvas[data-ready=true]').length===pictures,amount+1,{timeout:60_000});
      await owner.getByRole('button',{name:/^Restore/}).first().click();
      await stored(id,amount+1);
      await saved(owner);
      console.log('PASS the history has all '+(amount+1)+' pictures from before '+(restoring?'an earlier version was restored':'everything was deleted')+', and the page can close at once');
    }
  }

  // What a member types is refused in the dialog, or taken back with a notice.
  const id=await start();
  await owner.keyboard.press('Control+k');
  const dialog=owner.getByRole('dialog',{name:'Insert link'});
  await dialog.getByPlaceholder('Text to display').fill('typed link');
  for (const address of ['ftp://example.org/a','/guide','file:///C:/a','https://example.org/'+'a'.repeat(2100)]) {
    await dialog.getByPlaceholder('Paste a link').fill(address);
    await dialog.getByRole('alert').waitFor();
    assert.equal(await dialog.getByRole('button',{name:'Apply'}).isDisabled(),true);
  }
  await dialog.getByPlaceholder('Paste a link').fill('HTTPS://example.org/typed');
  await dialog.getByRole('button',{name:'Apply'}).click();
  await owner.keyboard.press('Enter');
  await owner.keyboard.type('200000. number');
  await owner.keyboard.press('Enter');
  await owner.keyboard.type('- item');
  for (let level=0;level<26;level++) {
    await owner.keyboard.press('Enter');
    await owner.keyboard.type('i');
    await owner.keyboard.press('Tab');
  }
  await owner.locator('.fp-toasts',{hasText:'Documents cannot save this change'}).waitFor();
  assert.match(await finish(id,['before','typed link','200000. number','item','after','peer']),/https:\/\/example.org\/typed/);
  // The last check leaves nothing in the history: undo and redo go on from the text before.
  await owner.keyboard.press('Control+z');
  await saved(owner);
  await finish(id,['before','peer','after']);
  console.log('PASS the link dialog refuses addresses that cannot be stored, and an edit that the service would refuse is not made');
}
try {
  if (mode==='login') {
    for (const index of [0,1,2]) {
      const existing=await readFile('/state/session-'+index+'.json','utf8').catch(()=>null);
      if (!existing) await session(index);
    }
  } else if (mode==='paste') {
    await paste();
  } else if (mode==='draft') {
    const authenticated=await session(0);
    const peer=await session(1);
    const profile=await mkdtemp('/tmp/documents-draft-browser.');
    let context=await chromium.launchPersistentContext(profile,{...chromiumOptions,ignoreHTTPSErrors:true});
    await context.addCookies(await authenticated.context().cookies());
    const owner=context.pages()[0] ?? await context.newPage();
    await owner.goto(origin);
    const created=await call(owner,'/documents','POST',payload('Server edition'));
    assert.equal(created.status,201);
    const {id}=created.data;
    await grant(owner,id,'editor');
    await opening(owner,id);
    const first=await call(owner,'/draft-key/'+id);
    const second=await call(peer,'/draft-key/'+id);
    assert.equal(first.status,200);
    assert.equal(second.status,200);
    assert.notEqual(first.data.key,second.data.key);
    assert.ok([403,404].includes((await call(owner,'/draft-key/'+id,'GET',undefined,undefined,'owner-development')).status));
    await pause(owner);
    await type(owner,' private unsent witness');
    await includes(owner,['private unsent witness']);
    const cookies=await context.cookies();
    const readRecords=()=>owner.evaluate(async () => {
      const db=await new Promise((resolve,reject)=>{
        const request=indexedDB.open('fp.documents.encrypted-drafts',1);
        request.onsuccess=()=>resolve(request.result);
        request.onerror=()=>reject(request.error);
      });
      const records=await new Promise((resolve,reject)=>{
        const request=db.transaction('drafts').objectStore('drafts').getAll();
        request.onsuccess=()=>resolve(request.result);
        request.onerror=()=>reject(request.error);
      });
      db.close();
      return records.map(row=>({
        ciphertext:Array.from(new Uint8Array(row.cipher)),iv:Array.from(row.iv),
        plain:JSON.stringify(row).includes('private unsent witness'),
      }));
    });
    let rows=[];
    for (let attempt=0;attempt<30 && !rows.length;attempt++) {
      rows=await readRecords();
      if (!rows.length) await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.equal(rows.length,1);
    assert.ok(!rows[0].plain);
    const ownerIdentity=(await credentials(0)).actor;
    const keyIsolation=await owner.evaluate(async ({key,wrongKey,row,actor,id})=>{
      const cryptoKey=encoded=>crypto.subtle.importKey('raw',
        Uint8Array.from(atob(encoded.replaceAll('-','+').replaceAll('_','/')),value=>value.charCodeAt(0)),
        'AES-GCM',false,['decrypt']);
      const read=async (encoded,organization)=>{
        const aad=new TextEncoder().encode(JSON.stringify(['documents-draft-v1',organization,actor,id]));
        try {
          const clear=await crypto.subtle.decrypt({name:'AES-GCM',iv:Uint8Array.from(row.iv),additionalData:aad},
            await cryptoKey(encoded),Uint8Array.from(row.ciphertext));
          return new TextDecoder().decode(clear).includes('private unsent witness');
        } catch { return false; }
      };
      return await read(key,'owner-documents') && !await read(wrongKey,'owner-documents') && !await read(key,'owner-development');
    },{key:first.data.key,wrongKey:second.data.key,row:rows[0],actor:ownerIdentity,id});
    assert.ok(keyIsolation);
    await owner.reload();
    await owner.getByRole('dialog',{name:'Recover unsent edits?'}).waitFor();
    await owner.getByRole('button',{name:'Cancel',exact:true}).click();
    await context.close();
    context=await chromium.launchPersistentContext(profile,{...chromiumOptions,ignoreHTTPSErrors:true});
    await context.clearCookies();
    await context.addCookies(await peer.context().cookies());
    const inSameBrowser=await context.newPage();
    await opening(inSameBrowser,id);
    await text(inSameBrowser,'Server edition');
    assert.equal(await inSameBrowser.getByRole('button',{name:'Recover local draft'}).count(),0);
    await inSameBrowser.close();
    await context.clearCookies();
    await context.addCookies(cookies);
    const reopened=await context.newPage();
    await opening(reopened,id);
    await reopened.getByRole('dialog',{name:'Recover unsent edits?'}).waitFor();
    await reopened.getByRole('button',{name:'Open recovered copy'}).click();
    await reopened.waitForURL(url=>url.pathname.includes('/document/')&&!url.pathname.endsWith(id));
    await includes(reopened,['private unsent witness']);
    const original=await call(reopened,at(id));
    assert.match(JSON.stringify(original.data.content),/Server edition/);
    assert.ok(!JSON.stringify(original.data.content).includes('private unsent witness'));
    await context.close();
    await rm(profile,{recursive:true,force:true});
    console.log('PASS encrypted draft survives reload and Chromium restart, stays isolated, and recovers to a private document');
  } else if (mode==='group') {
    const owner=await session(0);
    const peer=await session(1);
    const created=await call(owner,'/documents','POST',payload('Group witness'));
    assert.equal(created.status,201);
    const {id}=created.data;
    assert.equal((await call(owner,'/sharing/'+id,'PUT',{groupId:'unapproved',role:'editor'})).status,403);
    await opening(owner,id);
    await owner.getByRole('button',{name:'Share',exact:true}).click();
    await owner.getByLabel('Find a person or group').fill(group.name);
    await owner.getByRole('list',{name:'Matching recipients'}).getByRole('button',{name:group.name}).click();
    await owner.getByRole('button',{name:'Grant access'}).click();
    const role=owner.getByRole('combobox',{name:'Permission for '+group.name});
    await role.waitFor();
    await peer.goto(workspace);
    await peer.getByRole('tab',{name:'Shared with me'}).click();
    await peer.locator('a[href$="/document/'+id+'"]').click();
    await text(peer,'Group witness');
    assert.equal((await call(peer,at(id))).data.role,'viewer');
    assert.equal((await call(peer,'/draft-key/'+id)).status,403);
    assert.equal((await call(peer,at(id),'PUT',payload('Denied'),1)).status,403);
    await role.selectOption('commenter');
    let commenter;
    for (let attempt=0;attempt<20;attempt++) {
      commenter=await call(peer,at(id));
      if (commenter.data?.role==='commenter') break;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.equal(commenter.data.role,'commenter');
    assert.equal((await call(peer,at(id),'PUT',payload('Denied'),1)).status,403);
    const commentId='c1234567890123456';
    const comment=await peer.evaluate(async ({id,commentId,actor})=>{
      return (await fetch('/api/v1/plugins/org.fuzzypeanut.documents/comments/'+id+'/'+commentId,{
        method:'PUT',headers:{'Content-Type':'application/json','If-Match':'"0"','X-FP-Organization':'owner-documents'},
        body:JSON.stringify({id:commentId,quote:'Group',anchor:{from:1,to:6},authorId:actor,
          body:'Group commenter witness',createdAt:Date.now(),resolved:false,replies:[]}),
      })).status;
    },{id,commentId,actor:await peerId()});
    assert.equal(comment,200);
    await role.selectOption('editor');
    for (let attempt=0;attempt<20;attempt++) {
      if ((await call(peer,at(id))).data?.role==='editor') break;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    await opening(peer,id);
    await type(peer,' group editor');
    await includes(owner,['group editor']);
    await writeFile('/state/withdraw-ready',id,{mode:0o600});
    for (let attempt=0;attempt<200;attempt++) {
      if (await access('/state/withdraw-done').then(()=>true,()=>false)) break;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    // A group that also opens the application takes the whole route away with it.
    const gone=group.opensApplication ? 403 : 404;
    assert.equal((await call(peer,at(id))).status,gone);
    await (group.opensApplication ? peer.getByText('This application is unavailable.')
      : peer.getByRole('heading',{name:'You no longer have access to this document'})).waitFor({timeout:20_000});
    assert.ok(!(await peer.locator('body').textContent()).includes('Group witness'));
    assert.equal((await call(peer,'/draft-key/'+id)).status,gone);
    assert.equal((await call(peer,'/comments/'+id)).status,gone);
    assert.equal((await call(peer,stream(id)+'?version=0')).status,gone);
    assert.equal((await call(owner,at(id))).status,200);
    console.log('PASS real group viewer, commenter and editor roles and removal of live group access by Authorization');
  } else if (mode==='measure') {
    const editors=await Promise.all([session(0),session(1),session(2)]);
    const [owner]=editors;
    const initial=payload('Sustained collaboration qualification');
    initial.content.content=Array.from({length:180},(_,index)=>({type:'paragraph',content:[{
      type:'text',text:'Section '+String(index).padStart(3,'0')+' '+('Representative collaborative document text. '.repeat(18)).trim(),
    }]}));
    const created=await call(owner,'/documents','POST',initial);
    assert.equal(created.status,201);
    const {id}=created.data;
    for (const index of [1,2]) {
      const result=await call(owner,'/sharing/'+id,'PUT',{recipient:(await credentials(index)).actor,role:'editor'});
      assert.equal(result.status,200);
    }
    assert.equal((await call(owner,'/sharing/'+id,'PUT',{groupId:group.id,role:'viewer'})).status,200);
    await Promise.all(editors.map(page=>opening(page,id)));
    const records=[];
    const until=Date.now()+30_000;
    const measuredAt=Date.now();
    await Promise.all(editors.map(async (page,index)=>{
      const peer=editors[(index+1)%editors.length];
      for (let edit=0;Date.now()<until && edit<60;edit++) {
        const paragraph=editor(page).locator('p').filter({hasText:'Section '+String(index*60+edit).padStart(3,'0')});
        const marker=' edit-'+index+'-'+String(edit).padStart(4,'0')+' ';
        await paragraph.click({position:{x:18,y:10}});
        await page.keyboard.press('End');
        const started=performance.now();
        await page.keyboard.insertText(marker);
        await peer.locator('.fp-editor').getByText(marker.trim(),{exact:false}).first().waitFor({timeout:10_000});
        records.push({marker:marker.trim(),latency:performance.now()-started});
        await new Promise(resolve=>setTimeout(resolve,250));
      }
    }));
    const stored=await call(owner,at(id));
    assert.equal(stored.status,200);
    const persisted=JSON.stringify(stored.data.content);
    assert.ok(records.length>=30);
    assert.ok(records.every(record=>persisted.includes(record.marker)));
    const times=records.map(record=>record.latency).sort((a,b)=>a-b);
    const percentile=fraction=>times[Math.ceil(fraction*times.length)-1].toFixed(1);
    console.log(JSON.stringify({durationMs:Date.now()-measuredAt,browsers:editors.length,edits:records.length,
      initialBytes:new TextEncoder().encode(JSON.stringify(initial.content)).length,p50Ms:percentile(.5),p95Ms:percentile(.95),p99Ms:percentile(.99),
      savedRevision:stored.data.revision,missingEdits:0}));
  } else if (mode==='persisted') {
    const owner=await session(0);
    const {id,expected,base}=JSON.parse(await readFile('/state/collaboration-witness.json','utf8'));
    await opening(owner,id);
    await text(owner,expected);
    const history=await call(owner,at(id)+'&history=true');
    const replay=await call(owner,stream(id)+'?version='+base);
    assert.equal(replay.status,200);
    assert.ok(replay.data.steps.length>0);
    assert.equal(replay.data.steps.length,replay.data.clientIDs.length);
    assert.equal(history.status,200);
    // Edits within a few minutes share a copy. tests/backend.py covers who made one.
    assert.ok(history.data.items.length>=2);
    console.log('PASS collaborative document and history survive workload restart');
  } else {
    const owner=await session(0);
    const peer=await session(1);
    const created=await call(owner,'/documents','POST',payload('middle'));
    assert.equal(created.status,201);
    const {id}=created.data;
    await grant(owner,id,'editor');
    await opening(owner,id);
    await opening(peer,id);
    await text(owner,'middle');
    await text(peer,'middle');

    await pause(owner);
    await pause(peer);
    await type(owner,' Alice');
    await type(peer,' Bob');
    await text(owner,'middle Alice');
    await text(peer,'middle Bob');
    await resume(owner);
    await resume(peer);
    await includes(owner,['middle','Alice','Bob']);
    await text(peer,await editor(owner).textContent());
    console.log('PASS concurrent ProseMirror steps converge from the same base');

    await peer.bringToFront();
    await editor(peer).click();
    await peer.keyboard.press('End');
    await peer.keyboard.press('Control+Shift+ArrowLeft');
    await owner.locator('.fp-peer-cursor').waitFor();
    await owner.locator('.fp-peer-selection').first().waitFor();
    console.log('PASS separate browser renders live remote cursor and range');

    await owner.bringToFront();
    await editor(owner).focus();
    await owner.keyboard.press('Control+z');
    await text(owner,'middle Bob');
    await text(peer,'middle Bob');
    await owner.keyboard.press('Control+Shift+z');
    await includes(owner,['middle','Alice','Bob']);
    await text(peer,await editor(owner).textContent());
    console.log('PASS undo and redo preserve the other editor’s edits');

    await pause(peer);
    await type(peer,' offline');
    await type(owner,' online');
    await includes(owner,['middle','Alice','Bob','online']);
    await resume(peer);
    await includes(owner,['middle','Alice','Bob','online','offline']);
    const converged=await editor(owner).textContent();
    await text(peer,converged);
    console.log('PASS reconnect rebases pending transactions onto committed online edits');

    await pause(peer);
    await peer.locator('#fp-title-input').fill('Title saved after reconnect');
    await peer.locator('#fp-title-input').press('Enter');
    await peer.getByText('Offline',{exact:true}).waitFor();
    await resume(peer);
    await owner.waitForFunction(() => document.querySelector('#fp-title-input')?.value==='Title saved after reconnect',
      undefined,{timeout:20_000});
    console.log('PASS title autosave resumes after reconnect');

    const pixels=await owner.evaluate(() => {
      const canvas=document.createElement('canvas');
      canvas.width=32; canvas.height=24;
      const context=canvas.getContext('2d');
      context.fillStyle='#125b50'; context.fillRect(0,0,32,24);
      return canvas.toDataURL('image/png').split(',')[1];
    });
    await owner.locator('#fp-image-input').setInputFiles({
      name:'Shared image.png',mimeType:'image/png',buffer:Buffer.from(pixels,'base64'),
    });
    await editor(peer).getByRole('img',{name:'Shared image'}).waitFor();
    const imageState=await call(owner,at(id));
    assert.match(JSON.stringify(imageState.data.content),/data:image\/png;base64,/);
    const invalid=await call(owner,stream(id),'POST',{
      schemaVersion:2,clientId:'10000000-0000-4000-8000-000000000024',version:imageState.data.collaborationVersion,
      steps:[{stepType:'unknown'}],
    });
    assert.equal(invalid.status,400);
    assert.equal((await call(owner,at(id))).data.revision,imageState.data.revision);
    console.log('PASS shared native raster and authoritative invalid-step rejection');

    await grant(owner,id,'viewer');
    await peer.waitForFunction(() => document.querySelector('.fp-editor')?.getAttribute('contenteditable')==='false');
    const current=await call(owner,at(id));
    assert.equal(current.status,200);
    const denied=await call(peer,stream(id),'POST',{
      schemaVersion:2,clientId:'10000000-0000-4000-8000-000000000023',version:current.data.collaborationVersion,
      steps:[{stepType:'replace',from:1,to:1,slice:{content:[{type:'text',text:'Denied'}]}}],
    });
    assert.equal(denied.status,403);
    assert.equal((await call(peer,stream(id),'PUT',{
      clientId:'10000000-0000-4000-8000-000000000023',version:current.data.collaborationVersion,anchor:1,head:1,
    })).status,403);
    await grant(owner,id,'revoked');
    await peer.getByRole('heading',{name:'You no longer have access to this document'}).waitFor({timeout:20_000});
    assert.ok(!(await peer.locator('.fp-app').textContent()).includes('middle'));
    assert.equal((await call(peer,stream(id)+'?version='+current.data.collaborationVersion)).status,404);
    console.log('PASS role downgrade and revocation block steps, presence and subsequent reads');

    // A compatibility save invalidates the previous operation stream. Keep the unsent draft recoverable.
    await pause(owner);
    await type(owner,' draft');
    const alternate=await session(0);
    const before=await call(alternate,at(id));
    const reset=await call(alternate,at(id),'PUT',payload('Saved replacement'),before.data.revision);
    assert.equal(reset.status,200);
    await resume(owner);
    // The title bar offers the copy for as long as the draft is unsent; the notice offers it too.
    const copy=owner.getByRole('button',{name:'Download a copy',exact:true}).first();
    await copy.waitFor({timeout:20_000});
    await includes(owner,['middle','Alice','Bob','online','offline','draft']);
    const download=owner.waitForEvent('download');
    await copy.click();
    assert.match((await download).suggestedFilename(),/\.fpdoc$/);
    await owner.getByRole('button',{name:'Changed in another tab · Reload'}).click();
    await owner.getByRole('button',{name:'Open saved revision',exact:true}).click();
    await text(owner,'Saved replacement');
    const recovered=await call(owner,at(id));
    const base=recovered.data.collaborationVersion;
    await type(owner,' resumed');
    await text(owner,'Saved replacement resumed');
    let durable=false;
    for (let attempt=0;attempt<40 && !durable;attempt++) {
      const saved=await call(alternate,at(id));
      durable=saved.data?.collaborationVersion>base &&
        JSON.stringify(saved.data.content).includes('Saved replacement resumed');
      if (!durable) await new Promise(resolve=>setTimeout(resolve,150));
    }
    assert.ok(durable);
    await writeFile('/state/collaboration-witness.json',JSON.stringify({id,expected:'Saved replacement resumed',base}),{mode:0o600});
    console.log('PASS stale stream recovery preserves a downloadable draft and reopens the saved revision');
  }
} finally { await browser.close(); }
