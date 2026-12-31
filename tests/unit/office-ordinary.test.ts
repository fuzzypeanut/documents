import { readFile } from 'node:fs/promises';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { docxFormat } from '../../src/integration/office/docx';
import { odtFormat } from '../../src/integration/office/odt';
import { docFromJSON } from '../../src/model/document';

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const formats = { docx: docxFormat, odt: odtFormat };

async function open(name: string, data: Uint8Array) {
  const bytes = new Uint8Array(data).buffer;
  const result = await formats[name.split('.').at(-1) as keyof typeof formats].import!({ size: bytes.byteLength, arrayBuffer: async () => bytes } as unknown as File, name);
  return { doc: docFromJSON(result.content), comments: result.comments ?? [], warnings: result.warnings!.join(' ') };
}
/** A file written by LibreOffice Writer 26.8. */
const saved = async (name: string) => open(name, await readFile('tests/fixtures/office/' + name));

const level = (index: number, format: string, text: string, style = '') =>
  `<w:lvl w:ilvl="${index}"><w:start w:val="1"/><w:numFmt w:val="${format}"/>${style && `<w:pStyle w:val="${style}"/>`}<w:lvlText w:val="${text}"/></w:lvl>`;
const levels: Record<number, string[]> = {
  1: [level(0, 'decimal', '%1', 'Heading1'), level(1, 'decimal', '%1.%2', 'Heading2'), level(2, 'cardinalText', 'Part %3', 'Heading3')],
  2: [level(0, 'decimal', '%1.'), level(1, 'lowerLetter', '%2.'), level(2, 'lowerRoman', '%3.')],
  3: [level(0, 'bullet', '•'), level(1, 'bullet', 'o'), level(2, 'bullet', '▪')],
  4: [level(0, 'none', 'Note')],
};
const numbering = `<w:numbering xmlns:w="${word}">${Object.entries(levels).map(([id, parts]) => `<w:abstractNum w:abstractNumId="${id}">${parts.join('')}</w:abstractNum>`).join('')}${Object.keys(levels).map(id => `<w:num w:numId="${id}"><w:abstractNumId w:val="${id}"/></w:num>`).join('')}</w:numbering>`;
const styles = (numbered: boolean) => `<w:styles xmlns:w="${word}">${[1, 2, 3].map(n => `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/><w:pPr>${numbered ? `<w:numPr><w:ilvl w:val="${n - 1}"/><w:numId w:val="1"/></w:numPr>` : ''}<w:outlineLvl w:val="${n - 1}"/></w:pPr></w:style>`).join('')}</w:styles>`;

type Part = [text: string, style?: string, level?: number, list?: number];
async function docx(parts: Part[], numbered = false) {
  const zip = new JSZip();
  const body = parts.map(([text, style, at, list]) => `<w:p><w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ''}${list ? `<w:numPr><w:ilvl w:val="${at}"/><w:numId w:val="${list}"/></w:numPr>` : ''}</w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`).join('');
  zip.file('word/document.xml', `<w:document xmlns:w="${word}"><w:body>${body}</w:body></w:document>`);
  zip.file('word/numbering.xml', numbering);
  zip.file('word/styles.xml', styles(numbered));
  return open('sample.docx', await zip.generateAsync({ type: 'uint8array' }));
}
/** Each top-level block as its style and text, or each list as its type, marker, first number and items. */
const outline = (node: any): any => node.type === 'paragraph' ? node.attrs.style + ': ' + (node.content ?? []).map((part: any) => part.text).join('')
  : node.type === 'list_item' ? node.content.map(outline)
    : [node.type + ' ' + node.attrs.listStyle + (node.type === 'ordered_list' ? ' ' + node.attrs.order : ''), ...node.content.map(outline)];
const blocks = (doc: any) => doc.toJSON().content.map(outline);

describe('headings', () => {
  const report = ['h1: Report', 'normal: First text.', 'h2: Part', 'normal: More text.', 'h1: Next', 'normal: End.'];
  it('opens headings as Writer saves them', async () => {
    const { doc, warnings } = await saved('writer-headings.docx');
    expect(blocks(doc)).toEqual(report);
    expect(warnings).not.toMatch(/number/i);
  });
  it.each(['docx', 'odt'])('leaves out the numbers of headings from Writer with a message (%s)', async extension => {
    const { doc, warnings } = await saved('writer-numbered-headings.' + extension);
    expect(blocks(doc)).toEqual(report);
    expect(warnings).toContain('The numbers of headings are not kept.');
    expect(warnings).not.toContain('Word list numbers');
  });
  it('leaves out chapter numbers of Word styles and no other text', async () => {
    const { doc, warnings } = await docx([['Report', 'Heading1'], ['As chapter 1.1 says.'], ['Part', 'Heading2'], ['Deep', 'Heading3']], true);
    expect(blocks(doc)).toEqual(['h1: Report', 'normal: As chapter 1.1 says.', 'h2: Part', 'h3: Deep']);
    expect(warnings).toBe('The numbers of headings are not kept.');
  });
  it('takes chapter numbering set on the headings themselves the same way', async () => {
    const { doc } = await docx([['Report', 'Heading1', 0, 1], ['Text'], ['Part', 'Heading2', 1, 1]]);
    expect(blocks(doc)).toEqual(['h1: Report', 'normal: Text', 'h2: Part']);
  });
  it('keeps a heading that was put into an ordinary list', async () => {
    expect(blocks((await docx([['One', 'Heading1', 0, 2], ['Two', '', 0, 2]])).doc)).toEqual([['ordered_list decimal 1', ['h1: One'], ['normal: Two']]]);
  });
  it('says that text in place of a number is left out', async () => {
    const { doc, warnings } = await docx([['Text', '', 0, 4]]);
    expect(blocks(doc)).toEqual(['normal: Text']);
    expect(warnings).toContain('Text that Word puts before a paragraph');
  });
});

describe('Word lists that start or continue at a deeper level', () => {
  it('continues a deeper level after a paragraph', async () => {
    const { doc } = await docx([['one', '', 0, 2], ['Between'], ['a', '', 1, 2], ['b', '', 1, 2], ['two', '', 0, 2]]);
    expect(blocks(doc)).toEqual([['ordered_list decimal 1', ['normal: one']], 'normal: Between',
      ['ordered_list lower-alpha 1', ['normal: a'], ['normal: b']], ['ordered_list decimal 2', ['normal: two']]]);
    expect(doc.child(2).firstChild!.firstChild!.attrs.indent).toBe(36);
  });
  it('skips a level', async () => {
    const { doc } = await docx([['one', '', 0, 2], ['deep', '', 2, 2], ['a', '', 1, 2], ['two', '', 0, 2]]);
    expect(blocks(doc)).toEqual([['ordered_list decimal 1',
      ['normal: one', ['ordered_list lower-roman 1', ['normal: deep']], ['ordered_list decimal 1', ['normal: a']]], ['normal: two']]]);
  });
  it.each(['docx', 'odt'])('keeps the text of a tightly set list clear of its markers (%s)', async extension => {
    const { doc } = await saved('writer-tight-list.' + extension);
    const indents: number[] = [];
    doc.descendants(node => { if (node.type.name === 'list_item') indents.push(node.firstChild!.attrs.indent); });
    expect(indents).toEqual([0, 0, 0]);
  });
  it('keeps bullets inside numbers', async () => {
    expect(blocks((await docx([['one', '', 0, 2], ['dot', '', 1, 3], ['two', '', 0, 2]])).doc)).toEqual([['ordered_list decimal 1',
      ['normal: one', ['bullet_list disc', ['normal: dot']]], ['normal: two']]]);
  });
});

it.each(['docx', 'odt'])('puts a Writer comment without a range on the word before it (%s)', async extension => {
  const { doc, comments } = await saved('writer-comment.' + extension);
  expect(doc.textContent).toBe('Text with comment.');
  expect(comments).toMatchObject([{ quote: 'with', body: expect.stringContaining('A remark') }]);
  expect(doc.textBetween(comments[0].anchor!.from, comments[0].anchor!.to)).toBe('with');
});

it('finds the words of comments in a very long paragraph at once', async () => {
  const zip = new JSZip(), run = (text: string) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
  const marks = Array.from({ length: 50 }, (_, id) => run('word'.repeat(5000) + ' end' + id + '  ') + `<w:r><w:commentReference w:id="${id}"/></w:r>`);
  zip.file('word/document.xml', `<w:document xmlns:w="${word}"><w:body><w:p>${marks.join('')}</w:p></w:body></w:document>`);
  zip.file('word/comments.xml', `<w:comments xmlns:w="${word}">${marks.map((_, id) => `<w:comment w:id="${id}" w:author="A"><w:p>${run('note')}</w:p></w:comment>`).join('')}</w:comments>`);
  zip.file('word/_rels/document.xml.rels', '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/></Relationships>');
  const data = await zip.generateAsync({ type: 'uint8array' }), start = performance.now();
  const { doc, comments } = await open('long.docx', data);
  expect(comments.map(comment => comment.quote)).toEqual(marks.map((_, id) => 'end' + id));
  expect(doc.textBetween(comments[49].anchor!.from, comments[49].anchor!.to)).toBe('end49');
  expect(performance.now() - start).toBeLessThan(3000);
});

it.each(['docx', 'odt'])('keeps the reply to a Writer comment without a range (%s)', async extension => {
  const { doc, comments } = await saved('writer-reply.' + extension);
  expect(comments).toHaveLength(1);
  expect(comments[0].body).toContain('root comment');
  expect(comments[0].replies).toMatchObject([{ body: expect.stringContaining('Reply to A') }]);
  expect(doc.textBetween(comments[0].anchor!.from, comments[0].anchor!.to)).toBe(comments[0].quote);
});

it('takes the text of a formatted OpenDocument comment', async () => {
  const zip = await JSZip.loadAsync(await readFile('tests/fixtures/office/writer-comment.odt'));
  const content = await zip.file('content.xml')!.async('string');
  zip.file('content.xml', content.replace('>A remark<', '>A<text:s text:c="2"/><text:span text:style-name="T1">bold<text:tab/></text:span>remark<text:line-break/>end<'));
  const { comments, warnings } = await open('comment.odt', await zip.generateAsync({ type: 'uint8array' }));
  expect(comments[0].body).toContain('A  bold\tremark\nend');
  expect(warnings).toContain('The formatting of comments is not kept.');
  zip.file('content.xml', content.replace('>A remark<', '>A<text:note/>remark<'));
  await expect(open('comment.odt', await zip.generateAsync({ type: 'uint8array' }))).rejects.toThrow(/footnotes|non-text/);
});
