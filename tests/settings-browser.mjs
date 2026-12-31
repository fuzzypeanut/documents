import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright-core';

// Exercise the real native bundle in independent contexts, with settings transport simulated.
const legacy = ["fp.documents.library", "grid"], choice = "grid";
const key = 'org.fuzzypeanut.documents.library-layout';
const snapshot = {revision:0, values:{}};
const browser = await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM, args:['--no-sandbox']});
async function open() {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.route('https://fixture.test/**', route => route.request().url().endsWith('main.js')
    ? route.fulfill({path:'/dist/main.js',contentType:'text/javascript'})
    // The Shell's policy, from components/gateway/src/browser.rs in the platform.
    : route.fulfill({contentType:'text/html',body:'<main></main>',headers:{'content-security-policy':
      "default-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"}}));
  await page.exposeFunction('settings', (path, body) => {
    if (path === '/settings/effective') {
      return {values:Object.fromEntries(Object.entries(snapshot.values).map(([k,value]) => [k,{value,source:'personal'}]))};
    }
    assert.equal(path, '/settings/personal');
    if (body) {
      const update = JSON.parse(body);
      assert.equal(update.revision, snapshot.revision);
      assert.deepEqual(update.values, {[key]: choice});
      Object.assign(snapshot.values, update.values);
      snapshot.revision++;
    }
    return snapshot;
  });
  await page.goto('https://fixture.test/');
  return page;
}
async function mount(page, offline = false, actorId = 'one') {
  await page.evaluate(async ({offline,actorId}) => {
    await window.instance?.unmount();
    const {mount} = await import('/main.js');
    window.instance = await mount(document.querySelector('main'), {
      organization:'example', location:'/', user:{actorId}, navigate:()=>false,
      async request(path, options) {
        if (path === '/documents' && options?.method === 'POST') {
          window.created = JSON.parse(options.body);
          return {id:crypto.randomUUID()};
        }
        if (!path.startsWith('/settings/')) return {items:[],nextCursor:null};
        if (offline) throw new Error('offline');
        return window.settings(path,options?.body);
      },
    });
  }, {offline,actorId});
}
// The signed module is also the worker that makes pictures smaller, under the Shell's policy.
async function pictureWorker() {
  const page = await open();
  const answer = await page.evaluate(async () => {
    const canvas = Object.assign(document.createElement('canvas'), {width:1600, height:1200});
    const context = canvas.getContext('2d'), image = context.createImageData(1600, 1200);
    for (let at = 0; at < image.data.length; at++) image.data[at] = at % 4 === 3 ? 255 : Math.random() * 256;
    context.putImageData(image, 0, 0);
    const source = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg'));
    const worker = new Worker('/main.js', {type:'module'});
    return new Promise((resolve, reject) => {
      worker.onmessage = ({data}) => resolve(data);
      worker.onerror = event => reject(new Error(event.message || 'The worker did not start'));
      worker.postMessage({id:7, source, limit:500_000});
    });
  });
  const {id, picture} = answer;
  assert.deepEqual([id, picture?.width, picture?.height], [7, 1600, 1200], JSON.stringify(answer).slice(0, 200));
  assert.ok(picture.src.startsWith('data:image/png;base64,') && picture.src.length <= 500_000 && picture.across < 1600);
  console.log('PASS the signed module makes a picture smaller in a worker');
}
// O-2 in the real editor: a member changes the default, then an organization locks it.
async function pageDefault() {
  const page = await open();
  const setup = 'org.fuzzypeanut.documents.page-setup';
  await page.evaluate(async setup => {
    const {mount} = await import('/main.js');
    const id = crypto.randomUUID();
    const content = {type:'doc', content:[{type:'paragraph'}]};
    window.writes = []; window.creates = []; window.effective = null; window.offline = false;
    window.start = async () => {
      await window.instance?.unmount();
      window.instance = await mount(document.querySelector('main'), {
        organization:'example', location:'/document/' + id, user:{actorId:'one'}, navigate:()=>true,
        async request(path, options) {
          const body = options?.body && JSON.parse(options.body);
          if (window.offline && path.startsWith('/settings/')) throw new Error('offline');
          if (path === '/settings/effective') return {values:{[setup]:window.effective}};
          if (path === '/settings/personal') {
            if (body) window.writes.push(body);
            return {revision:window.writes.length, values:Object.assign({}, ...window.writes.map(write => write.values))};
          }
          if (path === '/documents' && options?.method === 'POST') {
            window.creates.push(body);
            return {id, revision:1};
          }
          if (path.startsWith('/documents?')) return {id, revision:1, title:'Existing', content, role:'owner',
            createdAt:'2026-01-01T00:00:00Z', updatedAt:'2026-01-01T00:00:00Z'};
          if (path.startsWith('/draft-key/')) return {key:'A'.repeat(43)};
          return {items:[], entries:[]};
        },
      });
    };
    await window.start();
  }, setup);
  const dialog = page.getByRole('dialog', {name:'Page setup'});
  const command = async label => {
    await page.getByRole('navigation', {name:'Menu bar'}).getByRole('button', {name:'File', exact:true}).dispatchEvent('mousedown');
    await page.getByRole('menu').last().locator('.fp-menu-item', {hasText:label}).first().click();
  };
  await command('Page setup…');
  // The Shell gives fields the text color of its own theme. In a dialog of the editor they must be readable all the same.
  await page.evaluate(() => {
    const shell = new CSSStyleSheet();
    shell.replaceSync('input, select { color: rgb(229, 238, 241) }');
    document.adoptedStyleSheets = [shell, ...document.adoptedStyleSheets];
  });
  const colors = await dialog.locator('input, select').evaluateAll(fields => fields.map(field => getComputedStyle(field).color));
  assert.ok(colors.length > 4);
  assert.deepEqual([...new Set(colors)], ['rgb(32, 33, 36)']);
  await dialog.getByLabel('Paper size').selectOption('a4');
  await dialog.getByLabel('Landscape').check();
  await dialog.getByRole('button', {name:'Set as default'}).click();
  await page.waitForFunction(() => window.writes.length === 1);
  const [{values}] = await page.evaluate(() => window.writes);
  assert.deepEqual(values, {[setup]:{value:'a4 landscape 72 72 72 72 #ffffff', locked:false}});
  await dialog.getByRole('button', {name:'Cancel'}).click();
  await page.evaluate(() => {
    window.effective = {source:'organization', value:'letter portrait 72 72 72 72 #ffffff', locked:true};
    return window.start();
  });
  await command('Page setup…');
  assert.equal(await dialog.getByRole('button', {name:'Set as default'}).isDisabled(), true);
  assert.equal(await dialog.getByText('Default controlled by organization').isVisible(), true);
  await dialog.getByRole('button', {name:'Cancel'}).click();
  await command('New');
  await page.waitForFunction(() => window.creates.length === 1);
  const [created] = await page.evaluate(() => window.creates);
  assert.equal(created.useDefaultPage, true);
  assert.equal(await page.evaluate(() => window.writes.length), 1);
  // O-4 in the real editor: settings are unreachable, and the document opens with the last known values.
  await page.evaluate(() => { window.offline = true; return window.start(); });
  await page.locator('.fp-editor').waitFor();
  const notice = page.getByText(/Settings could not be loaded/);
  await notice.waitFor();
  const box = await notice.boundingBox();
  assert.ok(box.y >= 0 && box.y + box.height <= page.viewportSize().height, `notice outside the window: ${JSON.stringify(box)}`);
  await command('Page setup…');
  assert.equal(await dialog.getByText('Default controlled by organization').isVisible(), true);
  await dialog.getByRole('button', {name:'Cancel'}).click();
  // Without a choice, the editor follows the workspace theme.
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.locator('.fp-app[data-theme=dark]').waitFor();
  await page.getByRole('button', {name:'Switch to light theme'}).waitFor();
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  await page.locator('.fp-app[data-theme=light]').waitFor();
  // "System" is the setting of the computer, also when it changes while the document is open.
  await page.evaluate(() => { document.documentElement.dataset.theme = 'system'; });
  for (const colorScheme of ['dark', 'light']) {
    await page.emulateMedia({colorScheme});
    await page.locator(`.fp-app[data-theme=${colorScheme}]:not(.fp-theme-preview)`).waitFor();
  }
  // The colors of the Shell follow the member's own choice.
  await page.getByRole('button', {name:'Switch to dark theme'}).click();
  await page.locator('.fp-app.fp-theme-preview[data-theme=dark]').waitFor();
  await page.emulateMedia({colorScheme:'dark'});
  await page.locator('.fp-app[data-theme=dark]:not(.fp-theme-preview)').waitFor();
  await page.emulateMedia({colorScheme:'light'});
  console.log('PASS the editor opens without the settings service, says so and follows the workspace theme');
  console.log('PASS personal page default, organization lock and server-applied page on a new document');
}
// The Shell unmounts the editor before it reloads the page. The newest edit must be in the draft when that is done,
// however slow the browser is.
const slowDrafts = page => page.evaluate(() => {
  const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  crypto.subtle.encrypt = async (...args) => {
    await new Promise(resolve => setTimeout(resolve, 300));
    return encrypt(...args);
  };
});
const closeEditor = page => page.evaluate(async () => {
  await window.instance.unmount();
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('fp.documents.encrypted-drafts', 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const all = db.transaction('drafts').objectStore('drafts').getAll();
  await new Promise(resolve => { all.onsuccess = resolve; });
  db.close();
  return all.result.length;
});
// The page is reloaded while the whole service is away. The document and the unsent edits come back with the service.
async function outage() {
  const page = await open();
  const start = () => page.evaluate(async () => {
    const {mount} = await import('/main.js');
    const id = '00000000-0000-4000-8000-000000000001';
    window.failed = [];
    window.instance = await mount(document.querySelector('main'), {
      organization:'example', location:'/document/' + id, user:{actorId:'one'}, navigate:()=>true,
      async request(path) {
        if (sessionStorage.getItem('down')) {
          window.failed.push(path);
          throw Object.assign(new Error('unavailable'), {status:503});
        }
        if (path === '/settings/effective') return {values:{}};
        if (path === '/settings/personal') return {revision:0, values:{}};
        if (path.startsWith('/documents?')) return {id, revision:1, title:'Existing', role:'owner', collaborationVersion:0,
          content:{type:'doc', content:[{type:'paragraph', content:[{type:'text', text:'Saved text'}]}]},
          createdAt:'2026-01-01T00:00:00Z', updatedAt:'2026-01-01T00:00:00Z'};
        if (path.startsWith('/draft-key/')) return {key:'A'.repeat(43)};
        if (path.startsWith('/collaboration/')) return {version:0, steps:[], clientIds:[], role:'owner', revision:1, title:'Existing', presence:[]};
        return {items:[], entries:[]};
      },
    });
  });
  await start();
  const editor = page.locator('.fp-editor');
  await editor.getByText('Saved text').waitFor();
  await page.waitForFunction(async () => (await indexedDB.databases()).some(db => db.name === 'fp.documents.encrypted-drafts'));
  await page.evaluate(() => sessionStorage.setItem('down', '1'));
  await editor.locator('p').first().click();
  await slowDrafts(page);
  await page.keyboard.insertText('Unsent ');
  assert.equal(await closeEditor(page), 1, 'the editor closed before its draft was written');
  await page.reload();
  await start();
  await page.getByText(/Settings could not be loaded/).waitFor();
  await page.waitForFunction(() => window.failed.filter(path => path.startsWith('/documents?')).length >= 2);
  assert.equal(await editor.getByText('Saved text').count(), 0);
  // It keeps trying by itself. Until it succeeds the page says so, offers to try at once and takes no edits.
  await page.getByRole('button', {name:'The document could not be loaded · Try again'}).waitFor();
  await locked(page);
  await page.evaluate(() => sessionStorage.removeItem('down'));
  await editor.getByText('Saved text').waitFor();
  await page.getByRole('dialog', {name:'Recover unsent edits?'}).waitFor();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', {name:'Download draft'}).click()]);
  assert.match(await readFile(await download.path(), 'utf8'), /Unsent/);
  console.log('PASS a reload during an outage opens the document and offers the draft when the service is back');
}
// A native editor on one shared document. The page sets window.service to choose how the service answers.
async function sharedEditor(service = {}) {
  const page = await open();
  await page.evaluate(async service => {
    const {mount} = await import('/main.js');
    const id = crypto.randomUUID();
    window.service = {schemaVersion:1, ...service}; window.writes = [];
    const fail = (status, code) => { throw Object.assign(new Error(code), {status, code}); };
    await mount(document.querySelector('main'), {
      organization:'example', location:'/document/' + id, user:{actorId:'one'}, navigate:()=>true,
      async request(path, options) {
        const {pull, push, schemaVersion} = window.service;
        const method = options?.method ?? 'GET';
        if (path.startsWith('/documents')) {
          if (method !== 'GET') window.writes.push(method + ' ' + path);
          while (window.service.load === 'wait') await new Promise(done => setTimeout(done, 50));
          if (window.service.load > 0) fail(window.service.load, 'UNAVAILABLE');
          return {id, revision:1, title:'Shared', role:'owner', collaborationVersion:0,
            content:{type:'doc', content:[{type:'paragraph', content:[{type:'text', text:'Saved text'}]}]}, createdAt:'2026-01-01T00:00:00Z', updatedAt:'2026-01-01T00:00:00Z'};
        }
        if (path.startsWith('/collaboration/')) {
          if (method === 'POST') { window.writes.push(JSON.parse(options.body)); fail(...push ?? [409, 'EDITOR_OUTDATED']); }
          if (pull) fail(...pull);
          return {steps:[], clientIDs:[], version:0, revision:1, title:'Shared', role:'owner', presence:[], schemaVersion};
        }
        if (path.startsWith('/draft-key/')) return {key:'A'.repeat(43)};
        return {items:[], entries:[], values:{}};
      },
    });
  }, service);
  await page.locator('.fp-loading').waitFor({state:'detached'});
  return {page, editor:page.locator('.fp-editor'), reload:page.getByRole('button', {name:'Documents was updated · Reload page'})};
}
const serve = (page, change) => page.evaluate(value => { Object.assign(window.service, value); }, change);
const locked = page => page.locator('.fp-editor[contenteditable=false]').waitFor();
async function leaving(page, leave) {
  const question = page.waitForEvent('dialog').then(async dialog => { await dialog.accept(); return dialog.type(); });
  await Promise.all([page.waitForEvent('load'), leave()]);
  assert.equal(await question, 'beforeunload');
}
// The service moves to another document schema while a tab is open. The tab must stop, say so and reload.
async function outdated() {
  // A reader learns it from the next update, without losing anything.
  const idle = await sharedEditor();
  await serve(idle.page, {schemaVersion:2});
  await idle.reload.waitFor();
  await locked(idle.page);
  assert.equal(await idle.page.getByRole('button', {name:'Download a copy'}).count(), 0);
  await Promise.all([idle.page.waitForEvent('load'), idle.reload.click()]);
  // A writer whose steps are refused keeps the text and is asked before leaving.
  const busy = await sharedEditor();
  await busy.editor.click();
  await busy.page.keyboard.insertText('Unsent');
  await busy.reload.waitFor();
  assert.equal(await busy.page.evaluate(() => window.writes[0].schemaVersion), 1);
  const message = busy.page.getByText(/Download a copy to keep your unsent changes, then reload/);
  await message.waitFor();
  await message.waitFor({state:'detached'});
  // The offer outlasts the message.
  const [copy] = await Promise.all([busy.page.waitForEvent('download'), busy.page.getByRole('button', {name:'Download a copy'}).click()]);
  assert.match(await readFile(await copy.path(), 'utf8'), /Unsent/);
  await leaving(busy.page, () => busy.reload.click());
  console.log('PASS an editor from another release stops, keeps unsent text and offers a page reload');
}
async function unavailable() {
  const retry = page => page.getByRole('button', {name:'The document could not be loaded · Try again'});
  const first = await sharedEditor({load:503});
  await retry(first.page).waitFor();
  await locked(first.page);
  assert.equal(await first.page.getByText('Not loaded', {exact:true}).isVisible(), true);
  // The page also repeats the request by itself, so hold the answer until the click.
  await serve(first.page, {load:'wait'});
  await retry(first.page).click();
  await first.page.getByText('Loading…', {exact:true}).waitFor();
  // The button stays and keeps the focus, also when the attempt fails.
  const focused = () => retry(first.page).evaluate(button => button.getRootNode().activeElement === button);
  assert.equal(await retry(first.page).getAttribute('aria-disabled'), 'true');
  assert.equal(await focused(), true);
  await serve(first.page, {load:503});
  await first.page.getByText('Not loaded', {exact:true}).waitFor();
  assert.equal(await retry(first.page).getAttribute('aria-disabled'), 'false');
  assert.equal(await focused(), true);
  await serve(first.page, {load:'wait'});
  await retry(first.page).click();
  await serve(first.page, {load:0});
  await first.page.locator('.fp-editor[contenteditable=true]', {hasText:'Saved text'}).waitFor();
  // A reset stream whose document cannot be reopened must not fall back to replacing the shared document.
  await serve(first.page, {pull:[409, 'COLLABORATION_RESET'], load:503});
  await retry(first.page).waitFor();
  await locked(first.page);
  await first.editor.click();
  await first.page.keyboard.insertText('Lost');
  await first.page.waitForTimeout(1500);
  assert.equal(await first.editor.innerText(), 'Saved text');
  assert.deepEqual(await first.page.evaluate(() => window.writes), []);
  await serve(first.page, {pull:null, load:'wait'});
  await retry(first.page).click();
  await serve(first.page, {load:0});
  await first.page.locator('.fp-editor[contenteditable=true]').waitFor();
  // An edit that the service does not answer stays pending.
  await serve(first.page, {push:[503, 'UNAVAILABLE']});
  await first.editor.click();
  await first.page.keyboard.insertText('Pending');
  await first.page.getByText('Offline', {exact:true}).waitFor();
  await leaving(first.page, () => first.page.reload());
  console.log('PASS a document that cannot be loaded stays read-only, and leaving with pending edits asks first');
}
async function discarded() {
  const {page, editor} = await sharedEditor({push:[400, 'INVALID_REQUEST']});
  const drafts = () => page.evaluate(() => new Promise(done => {
    const opened = indexedDB.open('fp.documents.encrypted-drafts', 1);
    opened.onsuccess = () => { opened.result.transaction('drafts').objectStore('drafts').count().onsuccess = event => { opened.result.close(); done(event.target.result); }; };
  }));
  const stored = async count => { for (let attempt = 0; await drafts() !== count; attempt++) { assert.ok(attempt < 50, `expected ${count} drafts`); await page.waitForTimeout(100); } };
  const retry = page.getByRole('button', {name:'The document could not be loaded · Try again'});
  const copy = page.locator('header').getByRole('button', {name:'Download a copy'});
  await editor.click();
  await page.keyboard.insertText('Unsent');
  await copy.waitFor();
  await stored(1);
  await serve(page, {load:503});
  await page.getByRole('button', {name:/Changed in another tab/}).click();
  await page.getByRole('button', {name:'Open saved revision'}).click();
  // The saved revision did not arrive, so the text and its draft are still the only copy.
  await retry.waitFor();
  assert.equal(await copy.isVisible(), true);
  await page.waitForTimeout(500);
  assert.equal(await drafts(), 1);
  await serve(page, {load:'wait'});
  await retry.click();
  await page.getByText('Loading…', {exact:true}).waitFor();
  assert.equal(await copy.isVisible(), true);
  assert.equal(await page.getByText('Saved', {exact:true}).count(), 0);
  assert.equal(await page.getByRole('button', {name:/Changed in another tab/}).count(), 0);
  await serve(page, {load:0});
  await page.locator('.fp-editor[contenteditable=true]').waitFor();
  assert.equal(await editor.innerText(), 'Saved text');
  await stored(0);
  assert.equal(await copy.count(), 0);
  assert.equal(await page.getByRole('button', {name:'Recover local draft'}).count(), 0);
  console.log('PASS a draft is discarded only once the saved revision has opened, and a retry shows that it is loading');
}
// The cursor goes into the text only right after the member's own "New document".
async function startInText() {
  const page = await open();
  const start = (location, role = 'owner') => page.evaluate(async ({location, role}) => {
    const {mount} = await import('/main.js');
    await window.instance?.unmount();
    window.instance = await mount(document.querySelector('main'), {
      organization:'example', location, user:{actorId:'one'}, navigate:path => { window.wanted = path; return true; },
      async request(path, options) {
        if (path === '/settings/effective') return {values:{}};
        if (path === '/settings/personal') return {revision:0, values:{}};
        if (path === '/documents' && options?.method === 'POST') return {id:'10000000-0000-4000-8000-000000000001', revision:1};
        if (path.startsWith('/documents?') && window.slow) await new Promise(resolve => setTimeout(resolve, 500));
        if (path.startsWith('/documents?')) return {id:new URLSearchParams(path.split('?')[1]).get('id'), revision:1, title:'Untitled document', role,
          createdAt:'2026-01-01T00:00:00Z', updatedAt:'2026-01-01T00:00:00Z', content:{type:'doc', content:[{type:'paragraph'}]}};
        if (path.startsWith('/draft-key/')) return {key:'A'.repeat(43)};
        return {items:[], entries:[], nextCursor:null};
      },
    });
  }, {location, role});
  const focused = async () => {
    await page.locator('.fp-editor').waitFor();
    await page.locator('.fp-loading').waitFor({state:'detached'});
    await page.waitForTimeout(100);
    return page.evaluate(() => document.activeElement === document.querySelector('.fp-editor'));
  };
  const create = async () => {
    await start('/');
    await page.evaluate(() => { window.wanted = ''; });
    await page.getByRole('button', {name:'New document'}).click();
    await page.waitForFunction(() => window.wanted);
    return page.evaluate(() => window.wanted);
  };
  const created = await create();
  await start(created);
  assert.equal(await focused(), true);
  // A member who goes elsewhere before or while it is loading stays there.
  await create();
  await page.evaluate(() => { document.body.prepend(Object.assign(document.createElement('button'), {id:'account'})); document.querySelector('#account').focus(); });
  await start(created);
  assert.equal(await focused(), false);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'account');
  await page.evaluate(() => document.querySelector('#account').remove());
  await create();
  await page.evaluate(() => { window.slow = true; });
  await start(created);
  await page.getByRole('textbox', {name:'Document title'}).evaluate(title => title.focus());
  assert.equal(await focused(), false);
  await page.evaluate(() => { window.slow = false; });
  await start(created);
  assert.equal(await focused(), false);
  await start(created, 'viewer');
  assert.equal(await focused(), false);
  await page.getByRole('link', {name:'Go to the text'}).focus();
  await page.keyboard.press('Enter');
  assert.equal(await focused(), true);
  console.log('PASS the cursor is in the text of a document that the member has just made, and one link leads into any other');
}
// Two members in one document. The service only keeps the order of their steps.
async function together() {
  const steps = [], clientIDs = [], id = '00000000-0000-4000-8000-000000000001';
  const member = async actorId => {
    const page = await open();
    await page.exposeFunction('collaborate', (method, from, body) => {
      if (method === 'POST') {
        const {version, steps:sent, clientId} = JSON.parse(body), accepted = version === steps.length;
        if (accepted) for (const step of sent) { steps.push(step); clientIDs.push(clientId); }
        return {accepted};
      }
      return {steps:steps.slice(from), clientIDs:clientIDs.slice(from), version:steps.length, role:'owner', presence:[]};
    });
    await page.evaluate(async ({actorId, id}) => {
      const {mount} = await import('/main.js');
      await mount(document.querySelector('main'), {
        organization:'example', location:'/document/' + id, user:{actorId}, navigate:() => true,
        async request(path, options) {
          if (path.startsWith('/collaboration/')) return window.collaborate(options?.method ?? 'GET', Number(path.split('version=')[1]), options?.body);
          if (path.startsWith('/documents?')) return {id, revision:1, collaborationVersion:0, title:'Together', role:'owner', createdAt:'2026-01-01T00:00:00Z', updatedAt:'2026-01-01T00:00:00Z',
            content:{type:'doc', content:['First', 'Second'].map(text => ({type:'paragraph', content:[{type:'text', text}]}))}};
          if (path.startsWith('/draft-key/')) return {key:'A'.repeat(43)};
          return {items:[], entries:[], values:{}, revision:0};
        },
      });
    }, {actorId, id});
    const text = page.locator('.fp-editor[contenteditable=true]');
    const shows = async (...lines) => {
      await page.waitForFunction(lines => JSON.stringify([...document.querySelectorAll('.fp-editor p')].map(line => line.textContent)) === lines, JSON.stringify(lines), {timeout:10_000})
        .catch(async () => assert.deepEqual(await text.locator('p').allInnerTexts(), lines));
    };
    await shows('First', 'Second');
    await text.click();
    return {page, shows};
  };
  const one = await member('one'), two = await member('two');
  await one.page.keyboard.press('Control+a');
  await one.page.keyboard.press('Delete');
  await two.shows('');
  await two.page.keyboard.type('Hello');
  await one.shows('Hello');
  await one.page.keyboard.press('Control+z');
  for (const {shows} of [one, two]) await shows('Hello', 'First', 'Second');
  await one.page.keyboard.press('Control+y');
  for (const {shows} of [one, two]) await shows('Hello', '');
  await one.page.keyboard.press('Control+z');
  for (const {shows} of [one, two]) await shows('Hello', 'First', 'Second');
  // The other member is still in their own text.
  await two.page.keyboard.type('Again ');
  for (const {shows} of [one, two]) await shows('Again Hello', 'First', 'Second');
  console.log('PASS Undo and Redo of one member keep what another member has written');
}
async function duplicate() {
  const page = await open();
  await page.evaluate(async () => {
    const {mount} = await import('/main.js');
    window.keys = [];
    await mount(document.querySelector('main'), {
      organization:'example', location:'/', user:{actorId:'one'}, navigate:path => { window.opened = path; return true; },
      async request(path, options) {
        if (path.includes('operation=duplicate')) {
          window.keys.push(new Headers(options.headers).get('Idempotency-Key'));
          if (window.keys.length === 1) throw new DOMException('No answer', 'TimeoutError');
          return {id:'copy', revision:1};
        }
        if (path.startsWith('/library')) return {nextCursor:null, items:[{id:'10000000-0000-4000-8000-000000000001', title:'Report', revision:3,
          role:'owner', starred:false, createdAt:'2026-01-01T00:00:00Z', updatedAt:'2026-01-01T00:00:00Z'}]};
        return {items:[], values:{}, revision:0};
      },
    });
  });
  for (const attempt of [1, 2]) {
    await page.locator('[id$="-trigger"]').click();
    await page.getByRole('menuitem', {name:/copy|duplicate/i}).click();
    await page.waitForFunction(count => window.keys.length === count, attempt);
  }
  await page.waitForFunction(() => window.opened);
  const [one, two] = await page.evaluate(() => window.keys);
  assert.ok(one && one === two);
  console.log('PASS duplicating again after no answer repeats the same request');
}
// The Shell's policy refuses style elements and attributes. Paragraph styles and the paper size must work all the same,
// only inside the editor, and be gone with it.
async function styles() {
  const page = await open();
  const start = () => page.evaluate(async () => {
    const {mount} = await import('/main.js');
    window.refused ??= [];
    document.addEventListener('securitypolicyviolation', event => window.refused.push(event.violatedDirective + ' ' + event.sample + ' ' + event.lineNumber));
    const paragraph = (text, attrs) => ({type:'paragraph', attrs, content:[{type:'text', text}]});
    window.editors = [];
    for (const [index, size] of ['a4', 'a5'].entries()) {
      const target = document.querySelector('main').appendChild(document.createElement('section'));
      const id = '00000000-0000-4000-8000-00000000000' + index;
      window.editors.push(await mount(target, {
        organization:'example', location:'/document/' + id, user:{actorId:'one'}, navigate:()=>true,
        async request(path) {
          if (path === '/settings/effective') return {values:{}};
          if (path === '/settings/personal') return {revision:0, values:{}};
          if (path.startsWith('/documents?')) return {id, revision:1, title:'Styles', role:'owner',
            createdAt:'2026-01-01T00:00:00Z', updatedAt:'2026-01-01T00:00:00Z', content:{type:'doc',
              attrs:{page:{size, orientation:'landscape', margins:{top:90, right:72, bottom:72, left:54}, color:'#ffffff'}},
              content:[paragraph('Title', {style:'title'}), paragraph('Heading', {style:'h1'}), paragraph('Body', {align:'right'})]}};
          if (path.startsWith('/draft-key/')) return {key:'A'.repeat(43)};
          return {items:[], entries:[]};
        },
      }));
    }
    // What another application or the Shell shows.
    const outside = document.body.appendChild(document.createElement('div'));
    outside.className = 'fp-editor';
    outside.append(document.createElement('h1'));
  });
  await start();
  await page.locator('section .fp-editor h1').nth(1).waitFor();
  const look = selector => page.locator(selector).evaluateAll(nodes => nodes.map(node => {
    const style = getComputedStyle(node);
    return [style.fontSize, style.paddingTop, style.paddingBottom, style.fontWeight].join(' ');
  }));
  const pt = (...values) => values.map(value => +(value * 4 / 3).toFixed(4) + 'px').join(' ');
  const heading = pt(20, 20, 6) + ' 400', title = pt(26, 0, 3) + ' 400', plain = '32px 0px 0px 700';
  assert.deepEqual(await look('section .fp-editor h1'), [heading, heading]);
  assert.deepEqual(await look('section .fp-editor p.fp-title'), [title, title]);
  assert.deepEqual(await look('body > .fp-editor h1'), [plain]);
  assert.equal(await page.locator('section .fp-editor p').last().evaluate(node => getComputedStyle(node).textAlign), 'right');
  const sheets = () => page.evaluate(() => document.adoptedStyleSheets.length + document.querySelectorAll('style').length);
  assert.equal(await sheets(), 2);

  // Closing one of two editors leaves the other one its styles.
  await page.evaluate(() => window.editors.pop().unmount());
  assert.deepEqual(await look('section .fp-editor h1'), [heading]);
  assert.equal(await sheets(), 1);

  // The printed page has the paper size of the document, and its text starts at the document's margins.
  await page.emulateMedia({media:'print'});
  await page.evaluate(() => {
    window.print = () => {
      const box = selector => document.querySelector('section ' + selector).getBoundingClientRect();
      window.printed = [box('.fp-page').x, box('.fp-page').y, box('.fp-page').width, box('.fp-page').height, box('.fp-editor p').x, box('.fp-editor p').y].map(Math.round);
    };
  });
  await page.locator('section .fp-editor').click();
  await page.keyboard.press('Control+p');
  assert.deepEqual(await page.evaluate(() => window.printed), [0, 0, 1123, 794, 72, 120]);
  await page.waitForFunction(() => document.adoptedStyleSheets.length === 1);
  await page.emulateMedia({media:null});
  const pdf = (await page.pdf({preferCSSPageSize:true})).toString('latin1');
  const boxes = [...pdf.matchAll(/\/MediaBox\s*\[([^\]]+)\]/g)].map(match => match[1].trim().split(/\s+/).map(Number));
  assert.equal(boxes.length, 1, 'one sheet of paper');
  assert.ok(Math.abs(boxes[0][2] - 841.89) < 1 && Math.abs(boxes[0][3] - 595.28) < 1, 'paper size ' + boxes[0]);
  assert.equal(await sheets(), 1);

  // An editor that is closed while it prints leaves nothing behind.
  await page.evaluate(() => { window.print = () => { window.during = document.adoptedStyleSheets.length; window.closing = window.editors.pop().unmount(); }; });
  await page.locator('section .fp-editor').click();
  await page.keyboard.press('Control+p');
  await page.evaluate(() => window.closing);
  assert.equal(await page.evaluate(() => window.during), 2);
  assert.equal(await sheets(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.className), '');
  assert.deepEqual(await page.evaluate(() => window.refused), []);
  console.log('PASS paragraph styles and the paper size under the policy of the Shell, for several editors and only while they are open');
}
// The policy also refuses pictures with data: addresses, and the style attributes of parsed HTML.
async function history() {
  const page = await open();
  await page.evaluate(async () => {
    const {mount} = await import('/main.js');
    window.refused = [];
    document.addEventListener('securitypolicyviolation', event => window.refused.push(event.violatedDirective + ' ' + event.sample));
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 20;
    const context = canvas.getContext('2d');
    context.fillStyle = '#ff0000';
    context.fillRect(0, 0, 20, 20);
    const item = (text, checked) => ({type:'list_item', attrs:{checked}, content:[{type:'paragraph', content:[{type:'text', text}]}]});
    const content = {type:'doc', content:[
      {type:'paragraph', attrs:{align:'right'}, content:[{type:'text', text:'Colored', marks:[{type:'color', attrs:{color:'#008000'}}]}]},
      {type:'paragraph', content:[{type:'image', attrs:{src:canvas.toDataURL('image/png'), alt:'Red square', width:60, height:60}}]},
      {type:'bullet_list', attrs:{listStyle:'check'}, content:[item('done', true), item('open', false)]},
    ]};
    const id = '00000000-0000-4000-8000-000000000001', at = '2026-01-01T00:00:00Z';
    await mount(document.querySelector('main'), {
      organization:'example', location:'/document/' + id, user:{actorId:'one'}, navigate:()=>true,
      async request(path) {
        if (path.includes('history=true')) return {items:[{version:1, createdAt:at, actorId:'one'}], nextVersion:null};
        if (path.startsWith('/documents?')) return {id, revision:1, title:'Pictures', role:'owner', content, createdAt:at, updatedAt:at, actorId:'one'};
        if (path.startsWith('/draft-key/')) return {key:'A'.repeat(43)};
        return {items:[], entries:[], values:{}};
      },
    });
  });
  // How many pixels of a part of the page have a color.
  const pixels = async (clip, color) => {
    const shot = (await page.screenshot({clip})).toString('base64');
    return page.evaluate(async ({shot, color}) => {
      const image = await createImageBitmap(new Blob([Uint8Array.from(atob(shot), byte => byte.charCodeAt(0))], {type:'image/png'}));
      const context = Object.assign(document.createElement('canvas'), {width:image.width, height:image.height}).getContext('2d');
      context.drawImage(image, 0, 0);
      const {data} = context.getImageData(0, 0, image.width, image.height);
      let count = 0;
      for (let at = 0; at < data.length; at += 4) if (color.every((value, index) => Math.abs(data[at + index] - value) < 25)) count++;
      return count;
    }, {shot, color});
  };
  const ticks = async root => {
    for (const [text, checked] of [['done', true], ['open', false]]) {
      const item = root.locator('li', {hasText:text});
      await item.scrollIntoViewIfNeeded();
      const {x, y} = await item.boundingBox();
      // Inside the border of the box beside the item.
      const clip = {x:Math.round(x) - 24, y:Math.round(y) + 5, width:10, height:10};
      const [white, blue] = [await pixels(clip, [255, 255, 255]), await pixels(clip, [26, 115, 232])];
      assert.ok(checked ? white >= 6 && blue >= 40 : blue === 0, `the box of "${text}" has ${white} white and ${blue} blue pixels`);
    }
  };
  const editor = page.locator('.fp-app .fp-editor[contenteditable=true]');
  await editor.locator('canvas[data-ready=true]').waitFor();
  await ticks(editor);
  await page.getByRole('button', {name:'Version history'}).click();
  await page.locator('.rev-main').click();
  const preview = page.locator('.preview-page');
  const picture = preview.getByRole('img', {name:'Red square'});
  await picture.waitFor();
  await page.waitForFunction(() => document.querySelector('.preview-page canvas')?.dataset.ready, undefined, {timeout:10_000});
  await picture.scrollIntoViewIfNeeded();
  const box = await picture.boundingBox();
  assert.deepEqual([box.width, box.height], [60, 60]);
  assert.ok(await pixels(box, [255, 0, 0]) > 3000, 'the picture of an earlier version');
  assert.deepEqual(await preview.locator('p').first().evaluate(node => [getComputedStyle(node).textAlign, getComputedStyle(node.querySelector('span')).color]),
    ['right', 'rgb(0, 128, 0)']);
  await ticks(preview);
  assert.deepEqual(await page.evaluate(() => window.refused), []);
  console.log('PASS pictures and formatting of an earlier version, and the ticks of checklists, under the policy of the Shell');
}
// Content of web pages that the service does not store as it is. backend/stored-values.json holds the editor to the service's rules.
async function pasting() {
  const page = await open();
  await page.evaluate(async () => {
    const {mount} = await import('/main.js');
    const id = '00000000-0000-4000-8000-000000000001', at = '2026-01-01T00:00:00Z';
    await mount(document.querySelector('main'), {
      organization:'example', location:'/document/' + id, user:{actorId:'one'}, navigate:()=>true,
      async request(path) {
        if (path.startsWith('/documents?')) return {id, revision:1, title:'Paste', role:'owner', content:{type:'doc', content:[{type:'paragraph'}]}, createdAt:at, updatedAt:at, actorId:'one'};
        if (path.startsWith('/draft-key/')) return {key:'A'.repeat(43)};
        return {items:[], entries:[], values:{}};
      },
    });
  });
  const editor = page.locator('.fp-app .fp-editor[contenteditable=true]');
  await editor.click();
  await editor.evaluate(node => {
    const canvas = Object.assign(document.createElement('canvas'), {width:30, height:20});
    canvas.getContext('2d').fillRect(0, 0, 30, 20);
    const links = ['/page', 'file:///C:/a', 'ftp://a.test/', 'https://a.test/' + 'a'.repeat(2100), 'HTTPS://a.test/B', '#part'];
    const pictures = [...['jpeg', 'webp', 'png'].map(type => canvas.toDataURL('image/' + type)), 'data:image/png;base64,AAAA'];
    const data = new DataTransfer();
    data.setData('text/html', '<p>links ' + links.map((href, index) => `<a href="${href}">link${index}</a>`).join(' ') + '</p><p>pictures ' + pictures.map(src => `<img src="${src}">`).join(' ') + ' end</p>');
    node.dispatchEvent(new ClipboardEvent('paste', {clipboardData:data, bubbles:true, cancelable:true}));
  });
  await page.locator('.fp-toasts', {hasText:'A picture was left out.'}).waitFor({timeout:10_000});
  assert.equal(await editor.locator('p').first().innerText(), 'links link0 link1 link2 link3 link4 link5');
  assert.deepEqual(await editor.locator('a').evaluateAll(links => links.map(link => link.getAttribute('href'))), ['https://a.test/B', '#part']);
  await page.waitForFunction(() => document.querySelectorAll('.fp-editor canvas[data-ready=true]').length === 3, undefined, {timeout:10_000});
  // An edit that the service would refuse is not made, and editing goes on.
  await page.keyboard.press('Enter');
  await page.keyboard.type('- item');
  for (let level = 0; level < 26; level++) { await page.keyboard.press('Enter'); await page.keyboard.type('i'); await page.keyboard.press('Tab'); }
  await page.locator('.fp-toasts', {hasText:'Documents cannot save this change'}).waitFor({timeout:10_000});
  const deepest = await editor.evaluate(node => Math.max(...[...node.querySelectorAll('li')].map(item => { let levels = 0; for (let at = item; at !== node; at = at.parentElement) levels++; return levels; })));
  assert.equal(deepest, 46);
  await page.keyboard.type(' more');
  assert.match(await editor.innerText(), /i more/);
  // The policy empties the styles of parsed markup in Chromium. Cut and pasted text keeps its formatting all the same.
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Delete');
  await editor.evaluate(node => {
    const data = new DataTransfer();
    data.setData('text/html', '<p>start</p><h2 style="text-align:center">Head</h2><p style="margin-left:36pt;text-indent:18pt;line-height:1.5"><span style="color:Red;font-size:18pt;font-family:Georgia">red</span> <span style="background-color:#b7e1cd">marked</span> <span style="color:inherit;background:transparent">plain</span></p>' +
      '<table><tr><td style="background-color:rgb(255, 238, 170);color:#d93025">cell</td></tr></table><p>end</p>');
    node.dispatchEvent(new ClipboardEvent('paste', {clipboardData:data, bubbles:true, cancelable:true}));
  });
  const formatting = () => editor.evaluate(node => [...node.querySelectorAll('h2,p,td,span')].map(element => element.tagName + ' ' + (element.getAttribute('style') ?? '') + ' ' + element.textContent));
  const formatted = await formatting(), all = formatted.join('\n');
  for (const part of ['H2 text-align:center', 'margin-left:36pt', 'text-indent:18pt', 'line-height:1.5', 'color:rgb(255, 0, 0)', 'font-size:18pt', 'Georgia', 'background-color:rgb(183, 225, 205)', 'TD background-color:rgb(255, 238, 170)', 'color:rgb(217, 48, 37)'])
    assert.ok(all.replace(/([\w-]+): /g, '$1:').replace(/; /g, ';').includes(part), part + ' in ' + all);
  assert.equal(await editor.locator('.fp-highlight').allInnerTexts().then(texts => texts.join()), 'marked');
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Control+x');
  await page.waitForFunction(() => !document.querySelector('.fp-editor').textContent);
  await page.keyboard.press('Control+v');
  await page.waitForFunction(() => document.querySelector('.fp-editor').textContent.includes('cell'));
  assert.deepEqual(await formatting(), formatted);
  console.log('PASS pasted links and pictures take the form that the service stores, and an edit that it would refuse is not made');
}
const read = page => page.locator("button[aria-label=\"Grid view\"]").getAttribute("aria-pressed", {timeout:5000});
try {
  const first = await open();
  await first.evaluate(([key,value]) => localStorage.setItem(key,value), legacy);
  await mount(first);
  assert.equal(snapshot.revision, 1);
  assert.equal(await first.evaluate(k => localStorage.getItem(k), legacy[0]), null);
  await first.getByRole('button', {name:'New document'}).click();
  assert.equal(await first.evaluate(() => window.created.useDefaultPage), true);
  const second = await open();
  await second.evaluate(([key,value]) => localStorage.setItem(key,value), ["fp.documents.library", "list"]);
  await mount(second);
  assert.equal(snapshot.revision, 1);
  assert.equal(await read(second), "true");
  assert.equal(await second.evaluate(k => localStorage.getItem(k), legacy[0]), null);
  await mount(second, true);
  assert.equal(await read(second), "true");
  assert.equal(await second.getByText(/Settings could not be loaded/).isVisible(),true);
  await mount(second, true, 'two');
  assert.notEqual(await read(second), "true");
  await pictureWorker();
  await pageDefault();
  await outage();
  await outdated();
  await unavailable();
  await discarded();
  await duplicate();
  await startInText();
  await together();
  await styles();
  await history();
  await pasting();
  console.log('PASS migration once, cross-browser preferences, offline warning and cache isolation');
} finally { await browser.close(); }
