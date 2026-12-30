import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MOD, blank, docJSON } from './fixtures';

/** SHELL_CSP of components/gateway/src/browser.rs in the platform: it leaves the style attributes of parsed markup empty. */
const POLICY = "default-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

let errors: string[] = [];
test.beforeEach(async ({ page }, { tags }) => {
  // The standalone editor shows pictures from data: addresses, which the policy refuses. The hosted one draws them on a canvas.
  if (!tags.includes('@pictures')) await page.route('**/*', async (route) => {
    if (route.request().resourceType() !== 'document') return route.fallback();
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': POLICY } });
  });
  errors = await blank(page);
});
test.afterEach(() => expect(errors).toEqual([]));

async function paste(page: Page, html: string, text = 'text', picture = false) {
  await page.evaluate(({ html, text, picture }) => {
    const data = new DataTransfer();
    data.setData('text/html', html);
    data.setData('text/plain', text);
    if (picture) data.items.add(new File([Uint8Array.from(atob(picture), (c) => c.charCodeAt(0))], 'cells.png', { type: 'image/png' }));
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
    // Firefox gives an event that a script makes no data.
    Object.defineProperty(event, 'clipboardData', { value: data });
    document.querySelector('.fp-editor')!.dispatchEvent(event);
  }, { html, text, picture: picture ? PIXEL : '' });
}

type Json = { type: string; attrs?: any; content?: Json[]; text?: string; marks?: { type: string; attrs?: any }[] };
const textOf = (node: Json): string => node.type === 'hard_break' ? '\n' : node.text ?? (node.content ?? []).map(textOf).join('');
/** The first table: each cell as its text, alignment, background, spans and the marks of its first text. */
async function table(page: Page) {
  const found = ((await docJSON(page)) as Json).content!.find((n) => n.type === 'table');
  return found?.content!.map((row) => row.content!.map((cell) => {
    const first = cell.content![0];
    return {
      type: cell.type, text: textOf(cell), align: first.attrs?.align ?? null, background: cell.attrs.background, span: [cell.attrs.rowspan, cell.attrs.colspan],
      marks: Object.fromEntries((first.content?.[0]?.marks ?? []).map((m) => [m.type, m.attrs ? Object.values(m.attrs)[0] : true])),
    };
  }));
}

test('cells from Spreadsheets keep their formatting', async ({ page }) => {
  await paste(page, '<meta charset="utf-8"><table style="border-collapse:collapse"><colgroup><col width="100"><col width="100"></colgroup>' +
    '<tr><td colspan="2" style="font-weight:bold;color:#ffffff;background-color:#1a73e8;text-align:center">Budget</td></tr>' +
    '<tr><td style="font-style:italic;text-decoration:underline line-through;font-size:14pt;font-family:Georgia">Rent &amp; more<br>second line</td><td style="text-align:right">1,200.00</td></tr></table>');
  const rows = (await table(page))!;
  expect(rows[0]).toEqual([{ type: 'table_cell', text: 'Budget', align: 'center', background: '#1a73e8', span: [1, 2], marks: { bold: true, color: '#ffffff' } }]);
  expect(rows[1][0]).toMatchObject({ text: 'Rent & more\nsecond line', marks: { italic: true, underline: true, strike: true, fontSize: 14, fontFamily: 'Georgia' } });
  expect(rows[1][1]).toMatchObject({ text: '1,200.00', align: 'right', marks: {} });
});

test('cells from Excel become a table, not the picture that Excel adds', async ({ page }) => {
  await paste(page, '<html xmlns:o="urn:schemas-microsoft-com:office:office"><head><style>\n<!--table\n\t{mso-displayed-decimal-separator:"\\.";}\n' +
    'td\n\t{color:black;font-size:11.0pt;font-weight:400;font-family:Calibri, sans-serif;text-align:general;}\n.xl65\n\t{font-weight:700;background:#FFFF00;text-align:center;}\n-->\n</style></head><body>' +
    "<table border=0 width=128><col width=64 span=2 style='width:48pt'><tr height=20><td class=xl65 width=64>Item</td><td class=xl65>Price</td></tr><tr><td>Tea</td><td align=right>2.5</td></tr></table></body></html>", 'Item\tPrice', true);
  const rows = (await table(page))!;
  expect(rows[0][0]).toMatchObject({ text: 'Item', align: 'center', background: '#ffff00', marks: { bold: true, fontSize: 11, fontFamily: 'Calibri' } });
  expect(rows[0][0].marks).not.toHaveProperty('highlight');
  expect(rows[1][1]).toMatchObject({ text: '2.5', align: 'right', background: null });
  await expect(page.locator('.fp-editor .fp-image')).toHaveCount(0);
});

test('cells from LibreOffice, and a row with its own background', async ({ page }) => {
  await paste(page, '<table cellspacing="0" border="0"><tr bgcolor="#EEEEEE"><td height="17" align="left" bgcolor="#FFE994"><b><font color="#C9211E">Red</font></b></td><td align="right" sdval="3">3</td></tr></table>', 'Red\t3', true);
  const [[red, three]] = (await table(page))!;
  expect(red).toMatchObject({ text: 'Red', align: 'left', background: '#ffe994', marks: { bold: true, color: '#c9211e' } });
  expect(three).toMatchObject({ text: '3', align: 'right', background: '#eeeeee', marks: {} });
});

test('what LibreOffice puts on the clipboard', async ({ page }) => {
  // Taken from the clipboard of LibreOffice 26.8.
  const sample = (name: string) => readFileSync(join(process.cwd(), 'tests/e2e/samples', name), 'utf8');
  await paste(page, sample('libreoffice-calc.html'), 'Budget 2027', true);
  const calc = (await table(page))!;
  expect(calc[0]).toMatchObject([{ text: 'Budget 2027', align: 'center', background: '#1a73e8', span: [1, 2], marks: { bold: true, color: '#ffffff' } }]);
  expect(calc[2][0]).toMatchObject({ text: 'Food', align: 'left', marks: { italic: true, underline: true, strike: true } });
  expect(calc[2][1]).toMatchObject({ text: '300', align: 'right', background: '#b7e1cd', marks: { fontSize: 13.5 } });
  await page.goto('about:blank');
  await blank(page);
  await paste(page, sample('libreoffice-writer.html'), 'Name');
  expect((await table(page))!.map((row) => row.map((c) => [c.type, c.text.trim(), c.align, c.background]))).toEqual([
    [['table_header', 'Name', 'center', '#ffeeaa'], ['table_header', 'Sum', 'right', '#ffeeaa']],
    [['table_cell', 'Tea', null, null], ['table_cell', '2.50', 'right', null]], [['table_cell', 'Milk', null, null], ['table_cell', '1.20', 'right', null]]]);
});

test('a table copied in Documents is the same after pasting', async ({ page }) => {
  await paste(page, '<table><tr><th><p>Head</p></th><th><p style="text-align:right">Sum</p></th></tr><tr><td style="background-color:#ffeeaa"><p>one <strong>two</strong></p></td><td style="text-align:center"><p>a</p><p style="text-align:right">b</p></td></tr></table>');
  const first = await table(page);
  expect(first![1][1].align).toBe('center');
  await page.keyboard.press(MOD + '+a');
  await page.keyboard.press(MOD + '+c');
  await page.goto('about:blank');
  await blank(page);
  expect(await table(page)).toBeUndefined();
  await page.keyboard.press(MOD + '+v');
  await expect.poll(() => table(page)).toEqual(first);
});

test('formatted text keeps its formatting', async ({ page }) => {
  // The first and the last paragraph join the text around them.
  await paste(page, '<p>before</p><p style="text-align:center;margin-left:36pt"><span style="font-weight:700;color:#ff0000;background-color:#ffff00">Bold</span> plain</p><p>after</p>');
  const [, paragraph] = ((await docJSON(page)) as Json).content!;
  expect(paragraph.attrs).toMatchObject({ align: 'center', indent: 36 });
  expect(paragraph.content![0].marks!.map((m) => m.type).sort()).toEqual(['bold', 'color', 'highlight']);
});

test('links and nesting that the service refuses stay as text', async ({ page }) => {
  const links = ['../page.html', 'file:///C:/x.xlsx', 'ftp://example.test/a', 'HTTPS://example.test/B', 'mailto:a@example.test', '#part', 'https://example.test/' + 'a'.repeat(2100)];
  await paste(page, '<p>start</p><p>' + links.map((href, i) => `<a href="${href}" title="${'t'.repeat(3000)}">link${i}</a> `).join('') + '</p><p>end</p>');
  const [, paragraph] = ((await docJSON(page)) as Json).content!;
  expect(textOf(paragraph)).toBe('link0 link1 link2 link3 link4 link5 link6');
  const kept = paragraph.content!.flatMap((n) => (n.marks ?? []).map((m) => m.attrs));
  expect(kept.map((a) => a.href)).toEqual(['https://example.test/B', 'mailto:a@example.test', '#part']);
  expect(Math.max(...kept.map((a) => a.title.length))).toBeLessThanOrEqual(2048);

  await page.keyboard.press('Enter');
  await paste(page, '<ul><li>'.repeat(40) + 'deep' + '</li></ul>'.repeat(40));
  const depth = (node: Json): number => 1 + Math.max(0, ...(node.content ?? []).map(depth));
  const stored = (await docJSON(page)) as Json;
  expect(depth(stored)).toBeLessThanOrEqual(49);
  expect(textOf(stored)).toContain('deep');
});

test('pictures in pasted markup are stored as PNG, and others are left out with a notice', async ({ page }) => {
  // As in the workspace. The standalone editor keeps pictures as they are.
  await page.evaluate(() => { (window as any).fpDocs.editor.opts.nativeImages = true; });
  const [jpeg, webp] = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    [canvas.width, canvas.height] = [30, 20];
    canvas.getContext('2d')!.fillRect(0, 0, 30, 20);
    return ['image/jpeg', 'image/webp'].map((type) => canvas.toDataURL(type));
  });
  expect([jpeg.slice(0, 15), webp.slice(0, 15)]).toEqual(['data:image/jpeg', 'data:image/webp']);
  const svg = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64');
  const huge = Buffer.from(PIXEL, 'base64');
  huge.writeUInt32BE(7000, 16);
  const pictures = [jpeg, webp, 'data:image/png;base64,' + PIXEL, svg, 'data:image/png;base64,' + huge.toString('base64'), 'data:image/jpeg;base64,AAAA'];
  await paste(page, '<p>before ' + pictures.map((src) => `<img src="${src}" width="99999" alt="${'a'.repeat(3000)}" data-wrap="x">`).join('') + ' after</p>');
  await expect(page.getByText('3 pictures were left out.', { exact: false })).toBeVisible();
  const images = ((await docJSON(page)) as Json).content!.flatMap((p) => p.content ?? []).filter((n) => n.type === 'image').map((n) => n.attrs);
  expect(images).toHaveLength(3);
  for (const { src, alt, wrap } of images) {
    expect(src).toMatch(/^data:image\/png;base64,iVBOR/);
    expect([alt.length <= 2048, wrap]).toEqual([true, 'inline']);
  }
  // The width of the markup is not valid. A picture that is made anew gets its own size, and a small PNG stays as it is.
  expect(images.map(({ width, height }) => [width, height])).toEqual([[30, 20], [30, 20], [null, null]]);
  await expect(page.locator('.fp-editor .fp-image canvas')).toHaveCount(3);
});

test('a picture goes where it was pasted, also when the member goes on meanwhile', async ({ page }) => {
  await paste(page, '<p>one</p><p>two</p>');
  const go = (then: 'select' | 'open') => page.evaluate((then) => {
    const { editor } = (window as any).fpDocs;
    editor.opts.nativeImages = true;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 20;
    const { state } = editor.view;
    const at = (from: number, to = from) => editor.view.dispatch(editor.view.state.tr.setSelection(state.selection.constructor.create(editor.view.state.doc, from, to)));
    at(4);
    editor.view.pasteHTML('<img src="' + canvas.toDataURL('image/jpeg') + '">');
    if (then === 'open') return editor.setDocument(state.doc);
    editor.view.dispatch(editor.view.state.tr.insertText('zero ', 1));
    at(1, editor.view.state.doc.content.size - 1);
  }, then);
  await go('open');
  await page.waitForTimeout(500);
  expect(JSON.stringify(await docJSON(page))).not.toContain('"image"');
  await go('select');
  await expect(page.locator('.fp-editor .fp-image')).toHaveCount(1);
  const [first, second] = ((await docJSON(page)) as Json).content!;
  expect([first.content!.map((n) => n.text ?? n.type), textOf(second)]).toEqual([['zero one', 'image'], 'two']);
});

test('a table without text that holds a picture gives way to the picture', { tag: '@pictures' }, async ({ page }) => {
  await paste(page, '<table><tr><td><img src="https://example.test/a.png"></td></tr></table>', '', true);
  await expect(page.locator('.fp-editor .fp-image')).toHaveCount(1);
  expect(await table(page)).toBeUndefined();
});

test('a picture is still pasted as a picture', { tag: '@pictures' }, async ({ page }) => {
  await paste(page, '<img src="https://example.test/a.png">', '', true);
  await expect(page.locator('.fp-editor .fp-image')).toHaveCount(1);
});

test('hostile markup neither runs, loads nor leaves values that cannot be stored', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (r) => requests.push(r.url()));
  await paste(page, '<style>@import url(https://evil.test/a.css);td{background:url(https://evil.test/b.png)}</style>' +
    '<table background="https://evil.test/c.png"><tr><td colspan="1000000000" rowspan="1000000000" onclick="window.hit=1" style="background-image:url(https://evil.test/d.png);background-color:var(--x);color:var(--y)">a' +
    '<img src="https://evil.test/e.png" onerror="window.hit=1"><script>window.hit=1</scr' + 'ipt><a href="javascript:window.hit=1">link</a></td></tr></table>' +
    '<p style="margin-left:999999px;line-height:0.01;color:color(display-p3 1 0 0)">after <span style="font-size:999pt;font-family:\'a$b\'">large</span></p><ol start="-3" data-style="no:style"><li>item</li></ol>');
  const rows = (await table(page))!;
  expect(rows[0][0]).toMatchObject({ text: 'alink', background: null, span: [1, 100], marks: {} });
  await paste(page, '<table><tr><td rowspan="150">tall</td><td>0</td></tr>' + '<tr><td>v</td></tr>'.repeat(149) + '</table>');
  const spans = JSON.stringify(await docJSON(page)).match(/"rowspan":\d+/g)!.map((s) => Number(s.slice(10)));
  expect(Math.max(...spans)).toBe(100);
  const stored = JSON.stringify(await docJSON(page));
  expect(stored).not.toMatch(/evil|javascript|onerror|var\(|display-p3|999|0\.01|a\$b|-3|no:style/);
  expect(await page.evaluate(() => (window as any).hit)).toBeUndefined();
  expect(requests.filter((u) => u.includes('evil'))).toEqual([]);
});
