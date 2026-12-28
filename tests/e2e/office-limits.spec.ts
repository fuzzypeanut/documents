import { expect, test, type Page } from '@playwright/test';
import JSZip from 'jszip';
import { blank, docJSON } from './fixtures';

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const relation = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const odf = ['office', 'text', 'style', 'table'].map(name => `xmlns:${name}="urn:oasis:names:tc:opendocument:xmlns:${name}:1.0"`).join(' ');
const odt = (body: string) => ({ mimetype: 'application/vnd.oasis.opendocument.text',
  'content.xml': `<office:document-content ${odf}><office:body><office:text>${body}</office:text></office:body></office:document-content>` });
const docx = (body: string, extra = {}) => ({ 'word/document.xml': `<w:document xmlns:w="${word}" xmlns:r="${relation}"><w:body>${body}</w:body></w:document>`, ...extra });
const link = { 'word/_rels/document.xml.rels': `<Relationships><Relationship Id="r1" Type="${relation}/hyperlink" Target="https://example.org/${'a'.repeat(2000)}" TargetMode="External"/></Relationships>` };
const linked = (style: string) => `<w:hyperlink r:id="r1"><w:r>${style}<w:t>x</w:t></w:r></w:hyperlink>`;

async function pick(page: Page, name: string, parts: Record<string, string>) {
  const zip = new JSZip();
  for (const [path, data] of Object.entries(parts)) zip.file(path, data);
  await page.locator('#fp-import-input').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }) });
}

for (const [name, reason, parts] of [
  ['elements.docx', 'structural limits', () => docx('<w:p/>'.repeat(200_000))],
  ['spaces.odt', 'exceeds the import limit', () => odt(`<text:p>${'<text:s text:c="4096"/>'.repeat(90_000)}</text:p>`)],
  ['links.docx', 'exceeds the import limit', () => docx(`<w:p>${(linked('<w:rPr><w:b/></w:rPr>') + linked('')).repeat(10_000)}</w:p>`, link)],
  ['grid.odt', 'oversized Office table', () => odt(`<table:table>${`<table:table-row>${'<table:table-cell table:number-columns-spanned="40"/>'.repeat(90)}</table:table-row>`.repeat(900)}</table:table>`)],
  ['anchors.docx', 'invalid Word comments', () => docx(`<w:p>${'<w:commentRangeStart w:id="0"/><w:ins w:author="A"><w:r><w:t>x</w:t></w:r></w:ins>'.repeat(20_000)}</w:p>`)],
] as const) test('refuses ' + name + ' before it exhausts the browser', async ({ page }) => {
  await blank(page);
  await page.keyboard.insertText('Keep this document');
  await pick(page, name, parts());
  await expect(page.getByText(new RegExp(reason))).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.fp-editor')).toContainText('Keep this document');
});

test('opens a long document with thousands of tracked changes', async ({ page }) => {
  test.setTimeout(90_000);
  await blank(page);
  page.on('dialog', dialog => dialog.accept());
  const body = '<w:p><w:r><w:t>Kept </w:t></w:r><w:ins w:author="A"><w:r><w:t>new</w:t></w:r></w:ins></w:p>'.repeat(4000);
  const started = Date.now();
  await pick(page, 'long.docx', docx(body));
  await expect(page.locator('#fp-title-input')).toHaveValue('long', { timeout: 60_000 });
  console.log('long.docx opened after ' + (Date.now() - started) + ' ms');
  const content = (await docJSON(page)).content;
  expect(content).toHaveLength(4000);
  expect(content[3999].content[1].marks[0].attrs.source).toBe('A');
});

const region = (id: number, content: string) => `<text:changed-region text:id="c${id}"><text:deletion>${content}</text:deletion></text:changed-region>`;
const listStyle = '<office:automatic-styles><text:list-style style:name="L"><text:list-level-style-number text:level="1"/></text:list-style></office:automatic-styles>';
const deletedItems = (items: number, siblings: number) => {
  const parts = odt(`<text:tracked-changes>${region(0, `<text:list>${'<text:list-item><text:p/></text:list-item>'.repeat(items)}</text:list>`)}</text:tracked-changes>` +
    `<text:list text:style-name="L"><text:list-item><text:p><text:change text:change-id="c0"/></text:p>${'<text:p/>'.repeat(siblings)}</text:list-item></text:list>`);
  return { ...parts, 'content.xml': parts['content.xml'].replace('<office:body>', listStyle + '<office:body>') };
};
const ids = Array.from({ length: 1000 }, (_, id) => id);
for (const [name, extension, refusal, parts] of [
  ['a deletion of 1000 list items before 40000 paragraphs', 'odt', undefined, () => deletedItems(1000, 40_000)],
  ['a deletion of 20000 list items', 'odt', 'too many paragraphs', () => deletedItems(20_000, 5000)],
  ['1000 deletions before 80000 siblings', 'odt', undefined, () => odt(`<text:tracked-changes>${ids.map(id => region(id, '<text:p>a</text:p><text:p>b</text:p>')).join('')}</text:tracked-changes>` +
    `<text:p>${ids.map(id => `<text:change text:change-id="c${id}"/>`).join('')}${'<text:s/>'.repeat(80_000)}</text:p>`)],
  ['a table of 30000 rows', 'docx', undefined, () => docx(`<w:tbl>${'<w:tr><w:tc/></w:tr>'.repeat(30_000)}</w:tbl>`)],
] as const) test('converts or refuses ' + name + ' without a long freeze', async ({ page }) => {
  await blank(page);
  const zip = new JSZip();
  for (const [path, data] of Object.entries(parts())) zip.file(path, data);
  const data = await zip.generateAsync({ type: 'base64', compression: 'DEFLATE' });
  const result = await page.evaluate(async ({ data, extension }) => {
    const format = (window as any).fpDocs.services.formats.find((item: { extension: string }) => item.extension === extension);
    const file = new File([Uint8Array.from(atob(data), byte => byte.charCodeAt(0))], 'hostile.' + extension);
    // Messages keep arriving unless something holds the page.
    const { port1, port2 } = new MessageChannel();
    const started = performance.now();
    let last = started, freeze = 0;
    const beat = () => { const now = performance.now(); freeze = Math.max(freeze, now - last); last = now; };
    port1.onmessage = () => { beat(); port2.postMessage(null); };
    port2.postMessage(null);
    const error = await format.import(file, file.name).then(() => undefined, (reason: Error) => reason.message);
    beat();
    port1.close();
    return { error, freeze: Math.round(freeze), total: Math.round(performance.now() - started) };
  }, { data, extension });
  console.log(name, JSON.stringify(result));
  if (refusal) expect(result.error).toContain(refusal); else expect(result.error).toBeUndefined();
  expect(result.freeze).toBeLessThan(5000);
});
