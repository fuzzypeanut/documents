import { test, expect, type Page } from '@playwright/test';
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
    document.querySelector('.fp-editor')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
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
  expect(rows[0]).toEqual([{ type: 'table_cell', text: 'Budget', align: 'center', background: 'rgb(26, 115, 232)', span: [1, 2], marks: { bold: true, color: 'rgb(255, 255, 255)' } }]);
  expect(rows[1][0]).toMatchObject({ text: 'Rent & more\nsecond line', marks: { italic: true, underline: true, strike: true, fontSize: 14, fontFamily: 'Georgia' } });
  expect(rows[1][1]).toMatchObject({ text: '1,200.00', align: 'right', marks: {} });
});

test('cells from Excel become a table, not the picture that Excel adds', async ({ page }) => {
  await paste(page, '<html xmlns:o="urn:schemas-microsoft-com:office:office"><head><style>\n<!--table\n\t{mso-displayed-decimal-separator:"\\.";}\n' +
    'td\n\t{color:black;font-size:11.0pt;font-weight:400;font-family:Calibri, sans-serif;text-align:general;}\n.xl65\n\t{font-weight:700;background:#FFFF00;text-align:center;}\n-->\n</style></head><body>' +
    "<table border=0 width=128><col width=64 span=2 style='width:48pt'><tr height=20><td class=xl65 width=64>Item</td><td class=xl65>Price</td></tr><tr><td>Tea</td><td align=right>2.5</td></tr></table></body></html>", 'Item\tPrice', true);
  const rows = (await table(page))!;
  expect(rows[0][0]).toMatchObject({ text: 'Item', align: 'center', background: 'rgb(255, 255, 0)', marks: { bold: true, fontSize: 11, fontFamily: 'Calibri' } });
  expect(rows[0][0].marks).not.toHaveProperty('highlight');
  expect(rows[1][1]).toMatchObject({ text: '2.5', align: 'right', background: null });
  await expect(page.locator('.fp-editor .fp-image')).toHaveCount(0);
});

test('cells from LibreOffice, and a row with its own background', async ({ page }) => {
  await paste(page, '<table cellspacing="0" border="0"><tr bgcolor="#EEEEEE"><td height="17" align="left" bgcolor="#FFE994"><b><font color="#C9211E">Red</font></b></td><td align="right" sdval="3">3</td></tr></table>', 'Red\t3', true);
  const [[red, three]] = (await table(page))!;
  expect(red).toMatchObject({ text: 'Red', align: 'left', background: 'rgb(255, 233, 148)', marks: { bold: true, color: 'rgb(201, 33, 30)' } });
  expect(three).toMatchObject({ text: '3', align: 'right', background: 'rgb(238, 238, 238)', marks: {} });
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
