import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { docxFormat } from '../../src/integration/office/docx';
import { FIELD_TEXT, INTERNAL_LINK } from '../../src/integration/office/fields';
import { odtFormat } from '../../src/integration/office/odt';
import { docFromJSON } from '../../src/model/document';

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const relation = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

async function open(format: typeof docxFormat, parts: Record<string, string>) {
  const zip = new JSZip();
  for (const [name, data] of Object.entries(parts)) zip.file(name, data);
  const bytes = await zip.generateAsync({ type: 'arraybuffer' });
  const result = await format.import!({ size: bytes.byteLength, arrayBuffer: async () => bytes } as unknown as File, 'sample.' + format.extension);
  const doc = docFromJSON(result.content);
  return { text: doc.textContent, doc, warnings: result.warnings! };
}
const docx = (paragraph: string) => open(docxFormat, { 'word/document.xml':
  `<w:document xmlns:w="${word}" xmlns:r="${relation}"><w:body><w:p>${paragraph}</w:p></w:body></w:document>` });
const odt = (paragraph: string) => open(odtFormat, { mimetype: 'application/vnd.oasis.opendocument.text', 'content.xml':
  `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:xlink="http://www.w3.org/1999/xlink"><office:body><office:text><text:p>${paragraph}</text:p></office:text></office:body></office:document-content>` });

const run = (text: string) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
const mark = (kind: string) => `<w:r><w:fldChar w:fldCharType="${kind}"/></w:r>`;
const code = (text: string) => `<w:r><w:instrText xml:space="preserve"> ${text} </w:instrText></w:r>`;
const field = (instruction: string, shown: string) => mark('begin') + code(instruction) + mark('separate') + shown + mark('end');

describe('Word fields', () => {
  it.each(['DATE \\@ "d MMMM yyyy"', 'REF _Ref1 \\h', 'SEQ Figure \\* ARABIC', 'HYPERLINK \\l "part"', '=SUM(ABOVE)'])('keeps the text of %s', async instruction => {
    const { text, warnings } = await docx(run('a ') + field(instruction, run('one') + run(' two')) + run(' b'));
    expect(text).toBe('a one two b');
    expect(warnings).toEqual([FIELD_TEXT]);
  });
  it('keeps simple and nested fields, and drops only what is inside a code', async () => {
    expect((await docx(`<w:fldSimple w:instr=" PAGE ">${run('3')}</w:fldSimple>`)).text).toBe('3');
    expect((await docx(field('REF a', run('x') + field('PAGEREF a', run('7')))))).toMatchObject({ text: 'x7' });
    expect((await docx(mark('begin') + code('=') + field('SEQ a', run('hidden')) + code('+1') + mark('separate') + run('8') + mark('end'))).text).toBe('8');
  });
  it.each([
    ['a changed code of a table of contents', mark('begin') + `<w:ins w:id="1" w:author="A" w:date="2026-01-01T00:00:00Z">${run('secret')}</w:ins>` + code('TOC') + mark('separate') + run('x') + mark('end')],
    ['an index entry', mark('begin') + code('XE "word"') + mark('end')],
    ['a link to a page', field('HYPERLINK "https://example.org/"', run('site'))],
    ['a field without an end', mark('begin') + code('DATE') + mark('separate') + run('today')],
    ['a field without shown text', mark('begin') + code('DATE') + mark('end')],
    ['a tracked change inside a code', mark('begin') + code('REF a') + `<w:ins w:id="1" w:author="A" w:date="2026-01-01T00:00:00Z">${run('secret')}</w:ins>` + mark('separate') + run('x') + mark('end')],
    ['a form', '<w:r><w:fldChar w:fldCharType="begin"><w:ffData/></w:fldChar></w:r>' + code('DATE') + mark('separate') + run('x') + mark('end')],
  ])('refuses %s', async (_name, content) => {
    await expect(docx(content)).rejects.toThrow(/advanced fields|unsupported Word run content/);
  });
});

it('keeps the text of links inside a Word document', async () => {
  const { text, doc, warnings } = await docx(`<w:bookmarkStart w:id="1" w:name="here"/>${run('Here')}<w:bookmarkEnd w:id="1"/><w:hyperlink w:anchor="here">${run(' there')}</w:hyperlink>`);
  expect([text, doc.firstChild!.childCount, warnings]).toEqual(['Here there', 1, [INTERNAL_LINK]]);
});

it('shows Word symbols as characters and refuses unknown ones', async () => {
  const symbol = (font: string, char: string) => docx(`<w:r><w:sym w:font="${font}" w:char="${char}"/></w:r>`);
  for (const [font, char, shown] of [['Wingdings', 'F0E0', '→'], ['Wingdings', 'F0FC', '✓'], ['Symbol', 'F061', 'α'], ['Symbol', 'F057', 'Ω'], ['Symbol', '00B0', '°'], ['Arial', '20AC', '€']])
    expect((await symbol(font, char)).text).toBe(shown);
  await expect(symbol('Webdings', 'F021')).rejects.toThrow('a symbol from a special font');
  await expect(symbol('Wingdings', 'F021')).rejects.toThrow('a symbol from a special font');
  expect((await docx(run('a') + '<w:r><w:softHyphen/></w:r>' + run('b'))).text).toBe('a' + String.fromCharCode(0xad) + 'b');
});

it('keeps the text of OpenDocument fields and inner links', async () => {
  const { text, warnings } = await odt('<text:bookmark-start text:name="b"/>On <text:date text:date-value="2026-05-01">1 May</text:date><text:bookmark-end text:name="b"/>, see <text:bookmark-ref text:ref-name="b">that</text:bookmark-ref> or <text:a xlink:href="#b">this</text:a>');
  expect(text).toBe('On 1 May, see that or this');
  expect(warnings.sort()).toEqual([FIELD_TEXT, INTERNAL_LINK].sort());
  await expect(odt('<text:text-input>x</text:text-input>')).rejects.toThrow('unsupported inline content');
});
