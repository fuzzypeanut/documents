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
