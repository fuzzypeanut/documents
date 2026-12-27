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
    : route.fulfill({contentType:'text/html',body:'<main></main>'}));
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
  await page.evaluate(() => sessionStorage.removeItem('down'));
  await editor.getByText('Saved text').waitFor();
  await page.getByRole('dialog', {name:'Recover unsent edits?'}).waitFor();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', {name:'Download draft'}).click()]);
  assert.match(await readFile(await download.path(), 'utf8'), /Unsent/);
  console.log('PASS a reload during an outage opens the document and offers the draft when the service is back');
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
  await pageDefault();
  await outage();
  console.log('PASS migration once, cross-browser preferences, offline warning and cache isolation');
} finally { await browser.close(); }
