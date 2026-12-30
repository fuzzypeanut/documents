import { test, expect, type Page } from '@playwright/test';
import { MOD, blank, docJSON, menu, pageCount } from './fixtures';

/** SHELL_CSP of components/gateway/src/browser.rs in the platform. */
const POLICY = "default-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

let errors: string[] = [];
test.beforeEach(async ({ page }) => {
  await page.route('**/*', async (route) => {
    if (route.request().resourceType() !== 'document') return route.fallback();
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': POLICY } });
  });
  errors = await blank(page);
  // Two providers that the editor does not know. The second one is hostile.
  await page.evaluate(async () => {
    const app = (window as any).fpDocs;
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 200;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#ff0000';
    context.fillRect(0, 0, 400, 200);
    const about = (name: string) => ({ name, alt: 'About ' + name, takenAt: '2026-12-30T10:00:00.000Z', outdated: false });
    const cells = (rows: number, value: string) => ({ columns: 2, rows: [[{ text: 'Item', header: 'column' }, { text: 'Price', header: 'column', align: 'right' }],
      ...Array.from({ length: rows }, (_, i) => [{ text: 'Row ' + (i + 1) }, { text: value, align: 'right' }])] });
    const state = (window as any).provider = { access: true, value: '5', opened: [] as string[] };
    const host = {
      providers: async () => [{ pluginId: 'org.example.figures', name: 'Figures' }, { pluginId: 'org.example.other', name: 'Other' }],
      pick: async (id: string) => ({ reference: id.endsWith('other') ? 'hostile' : (window as any).choice ?? 'small', name: 'x', live: true }),
      open: async (_: string, reference: string) => { state.opened.push(reference); return true; },
      read: async (_: string, reference: string) => {
        if (!state.access) throw Object.assign(new Error('no'), { problem: 'UNAVAILABLE' });
        if (reference === 'picture') return { kind: 'picture', ...about('Chart'), picture: { png: canvas.toDataURL('image/png').split(',')[1], width: 400, height: 200, scale: 2 } };
        if (reference === 'hostile') return { kind: 'table', ...about('<img src=x onerror=alert(1)>'), table: { columns: 1, rows: [[{ text: '<script>alert(1)</script><a href="https://example.org">x</a>' }]] } };
        return { kind: 'table', ...about('Budget'), table: cells(reference === 'long' ? 120 : 2, state.value) };
      },
    };
    app.services.content = host;
    app.contents.host = host;
    // The editor was made before there was a host.
    app.editor.opts.onContentAction = app.contentAction;
    await app.contents.find();
  });
});
test.afterEach(() => expect(errors).toEqual([]));

const choose = (page: Page, reference: string) => page.evaluate((reference) => { (window as any).choice = reference; }, reference);
async function insert(page: Page, reference = 'small', from = 'Figures') {
  await choose(page, reference);
  await menu(page, 'Insert', 'From another application', from);
  await expect(page.getByRole('dialog', { name: 'Insert from ' + from })).toBeVisible();
}
/** Inserts it and selects it. */
async function placed(page: Page) {
  const before = await page.locator('.fp-content').count();
  await page.getByRole('button', { name: 'Insert', exact: true }).last().click();
  await expect(page.locator('.fp-content')).toHaveCount(before + 1);
  // What is typed next is behind the element.
  expect(await page.evaluate(() => (window as any).fpDocs.ed.selection.empty)).toBe(true);
  await page.locator('.fp-content').last().click({ position: { x: 5, y: 5 } });
}
const elements = async (page: Page) => (await docJSON(page)).content.filter((node: any) => node.type === 'inserted_content');

test('a fixed copy has real header cells, one name and stays after a refresh', async ({ page }) => {
  await insert(page);
  await expect(page.getByRole('dialog')).toContainText('Everybody who can read this document sees this content');
  await expect(page.getByRole('radio', { name: 'Fixed copy' })).toBeChecked();
  await placed(page);
  const group = page.getByRole('group', { name: 'Table from Figures: Budget' });
  await expect(group.getByRole('columnheader')).toHaveText(['Item', 'Price']);
  await expect(page.getByRole('toolbar', { name: 'Inserted content' })).toBeVisible();
  await page.evaluate(() => { (window as any).provider.value = '6'; });
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(page.getByRole('dialog', { name: 'Refresh content' })).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Refresh' }).click();
  await expect(group.getByRole('cell').nth(1)).toHaveText('6');
  await page.keyboard.press(MOD + '+z');
  await expect(group.getByRole('cell').nth(1)).toHaveText('5');
});

test('Escape inserts nothing and the text goes on where the member was', async ({ page }) => {
  await page.keyboard.type('Before');
  await insert(page);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.keyboard.type(' after');
  expect(await elements(page)).toEqual([]);
  await expect(page.locator('.fp-editor')).toHaveText('Before after');
});

test('live content shows nothing without access and becomes fixed only as a new choice', async ({ page }) => {
  await insert(page);
  await page.getByRole('radio', { name: 'Live content' }).check();
  await page.getByRole('textbox', { name: /^Description/ }).fill('Our budget');
  await placed(page);
  await expect(page.getByRole('cell', { name: 'Row 1' })).toBeVisible();
  expect(JSON.stringify(await elements(page))).not.toMatch(/Budget"|Row 1/);
  await page.evaluate(() => { (window as any).provider.access = false; });
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(page.locator('.fp-content-note')).toHaveText(/^Live content from Figures\./);
  await expect(page.getByRole('cell')).toHaveCount(0);
  await page.evaluate(() => { (window as any).provider.access = true; });
  await page.getByRole('button', { name: 'Store a fixed copy' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Store copy' }).click();
  expect((await elements(page))[0]).toMatchObject({ attrs: { live: false, name: 'Budget' } });
});

test('a long table goes over several pages, with its headers and without a cut row', async ({ page }) => {
  await insert(page, 'long');
  await placed(page);
  await expect.poll(() => pageCount(page)).toBeGreaterThan(2);
  const cut = () => page.evaluate(() => {
    const pages = [...document.querySelectorAll('.fp-page')].map((one) => one.getBoundingClientRect());
    return [...document.querySelectorAll('.fp-content-table tr:not(.fp-table-page-spacer)')].filter((row) => {
      const { top, bottom } = row.getBoundingClientRect();
      return !pages.some((one) => top >= one.top && bottom <= one.bottom);
    }).length;
  });
  await expect.poll(cut).toBe(0);
  await expect.poll(() => page.locator('.fp-content-table tr.fp-table-continued').count()).toBe((await pageCount(page)) - 1);
  // A new layout does not add gaps to the old ones.
  await page.keyboard.press('ArrowRight');
  await page.keyboard.type('More text');
  await expect.poll(cut).toBe(0);
  await expect(page.locator('.fp-content-table tr.fp-table-continued')).toHaveCount((await pageCount(page)) - 1);
});

test('a picture is drawn under the policy of the Shell, and markup of a provider is only text', async ({ page }) => {
  await insert(page, 'picture');
  await placed(page);
  const canvas = page.locator('.fp-content canvas');
  await expect(canvas).toHaveAttribute('data-ready', 'true');
  expect(await canvas.evaluate((one: HTMLCanvasElement) => [...one.getContext('2d')!.getImageData(5, 5, 1, 1).data])).toEqual([255, 0, 0, 255]);
  expect((await canvas.boundingBox())!.width).toBeCloseTo(200, 0);
  await page.keyboard.press('ArrowRight');
  await insert(page, '', 'Other');
  await placed(page);
  await expect(page.locator('.fp-content td')).toHaveText('<script>alert(1)</script><a href="https://example.org">x</a>');
  await expect(page.locator('.fp-content script, .fp-content a, .fp-content img')).toHaveCount(0);
});

test('copy and paste keep the element, with real keys', async ({ page }) => {
  await insert(page);
  await placed(page);
  await expect(page.locator('.fp-content')).toHaveCount(1);
  await page.keyboard.press(MOD + '+c');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press(MOD + '+v');
  await expect(page.locator('.fp-content')).toHaveCount(2);
  const [first, second] = await elements(page);
  expect(second).toEqual(first);
});

test('the buttons of readers cover nothing, and the pages are the same with them', async ({ page }) => {
  await page.evaluate(() => {
    const host = (window as any).fpDocs.services.content, read = host.read;
    host.read = async (id: string, reference: string) => ({ ...(await read(id, reference)), name: 'Household budget for the year 2026 with all rooms, Overview, A1:F40', outdated: true });
  });
  for (const [reference, width] of [['small', ''], ['small', '150'], ['picture', '']]) {
    await insert(page, reference);
    if (width) await page.getByRole('spinbutton', { name: /^Width/ }).fill(width);
    await page.getByRole('button', { name: 'Insert', exact: true }).last().click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  }
  const heights = () => page.locator('.fp-content').evaluateAll((all) => all.map((one) => (one as HTMLElement).offsetHeight));
  const before = await heights();
  await expect(page.locator('.fp-content-actions button:visible')).toHaveCount(0);
  await page.evaluate(() => { (window as any).fpDocs.mode = 'viewing'; });
  await expect(page.locator('.fp-content-actions button:visible')).toHaveCount(3);
  expect(await heights()).toEqual(before);
  const covered = await page.locator('.fp-content').evaluateAll((all) => all.flatMap((one) => {
    const range = document.createRange();
    range.selectNodeContents(one.querySelector('.fp-content-note')!);
    const others = [...range.getClientRects(), one.querySelector('table, canvas')!.getBoundingClientRect()];
    return [...one.querySelectorAll('.fp-content-actions button:not([hidden])')].map((button) => button.getBoundingClientRect())
      .filter((a) => others.some((b) => a.right > b.left + 1 && a.left < b.right - 1 && a.bottom > b.top + 1 && a.top < b.bottom - 1));
  }));
  expect(covered).toEqual([]);
});

test('a print from the menu of the browser says that it has live content', async ({ page }) => {
  await insert(page);
  await page.getByRole('radio', { name: 'Live content' }).check();
  await page.getByRole('textbox', { name: /^Description/ }).fill('Our budget');
  await placed(page);
  await page.evaluate(() => {
    (window as any).fpDocs.mode = 'viewing';
    (window as any).printed = [];
    window.confirm = () => true;
    window.print = () => { dispatchEvent(new Event('beforeprint')); (window as any).printed.push(document.querySelectorAll('.fp-print-notice').length); };
  });
  const notice = page.locator('.fp-print-notice');
  await page.emulateMedia({ media: 'print' });
  await page.evaluate(() => { dispatchEvent(new Event('beforeprint')); });
  await expect(notice).toBeVisible();
  await expect(page.locator('.fp-content-actions button:visible')).toHaveCount(0);
  await page.evaluate(() => { dispatchEvent(new Event('afterprint')); });
  await expect(notice).toHaveCount(0);
  // The application has asked already.
  await page.evaluate(() => (window as any).fpDocs.print());
  expect(await page.evaluate(() => (window as any).printed)).toEqual([0]);
  await page.emulateMedia({ media: null });
});

test('the source opens from the toolbar', async ({ page }) => {
  await insert(page);
  await placed(page);
  await page.getByRole('button', { name: 'Open in Figures' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).provider.opened)).toEqual(['small']);
});
