import { readFile } from 'node:fs/promises';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { docxFormat } from '../../src/integration/office/docx';
import { CONTENTS_TEXT, FIELD_TEXT, INTERNAL_LINK } from '../../src/integration/office/fields';
import { NOTES_AT_END, NOTES_RENUMBERED } from '../../src/integration/office/footnotes';
import { odtFormat } from '../../src/integration/office/odt';
import { docFromJSON } from '../../src/model/document';

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const relation = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const formats = { docx: docxFormat, odt: odtFormat };

/** Each paragraph as its style and text, with raised text in ^ and links in <>. */
async function open(name: string, data: Uint8Array) {
  const bytes = new Uint8Array(data).buffer;
  const result = await formats[name.split('.').at(-1) as keyof typeof formats].import!({ size: bytes.byteLength, arrayBuffer: async () => bytes } as unknown as File, name);
  const doc = docFromJSON(result.content), lines: string[] = [];
  doc.descendants(node => {
    if (node.type.name !== 'paragraph') return;
    let line = '';
    node.forEach(part => {
      const marks = part.marks.map(mark => mark.type.name), change = part.marks.find(mark => mark.type.name === 'reviewChange')?.attrs.kind;
      const text = marks.includes('superscript') ? '^' + part.text + '^' : marks.includes('link') ? '<' + part.text + '>' : part.text ?? '';
      line += change ? '[' + change + ' ' + text + ']' : text;
    });
    lines.push(node.attrs.style + ': ' + line);
  });
  return { lines, warnings: result.warnings! };
}
/** A file written by LibreOffice Writer 26.8. */
const saved = async (name: string) => open(name, await readFile('tests/fixtures/office/' + name));

const run = (text: string) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
const p = (content: string, style = '') => `<w:p>${style && `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>`}${content}</w:p>`;
const reference = (id: number, kind = 'footnote', more = '') => `<w:r><w:${kind}Reference w:id="${id}"/>${more}</w:r>`;
const note = (id: number, content: string, kind = 'footnote') => `<w:${kind} w:id="${id}"><w:p><w:r><w:${kind}Ref/></w:r>${content}</w:p></w:${kind}>`;
async function docx(body: string, notes: Record<string, string> = {}, more: Record<string, string> = {}) {
  const zip = new JSZip(), part = (name: string, content: string) => `<w:${name} xmlns:w="${word}" xmlns:r="${relation}">${content}</w:${name}>`;
  zip.file('word/document.xml', part('document', '<w:body>' + body + '</w:body>'));
  for (const [kind, content] of Object.entries(notes)) zip.file(`word/${kind}s.xml`, part(kind + 's', `<w:${kind} w:type="separator" w:id="0"><w:p><w:r><w:separator/></w:r></w:p></w:${kind}>` + content));
  zip.file('word/_rels/document.xml.rels', `<Relationships>${Object.keys(notes).map((kind, index) => `<Relationship Id="rId${index + 1}" Type="${relation}/${kind}s" Target="${kind}s.xml"/>`).join('')}</Relationships>`);
  for (const [name, content] of Object.entries(more)) zip.file(name, content);
  return open('sample.docx', await zip.generateAsync({ type: 'uint8array' }));
}
const odt = async (text: string) => {
  const zip = new JSZip();
  zip.file('mimetype', 'application/vnd.oasis.opendocument.text');
  zip.file('content.xml', `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/"><office:body><office:text>${text}</office:text></office:body></office:document-content>`);
  return open('sample.odt', await zip.generateAsync({ type: 'uint8array' }));
};
const odfNote = (label: string, text: string) => `<text:note text:note-class="footnote"><text:note-citation>${label}</text:note-citation><text:note-body>${text}</text:note-body></text:note>`;

describe('footnotes and endnotes', () => {
  it.each(['docx', 'odt'])('puts the notes of a Writer file at its end, in its language (%s)', async extension => {
    const { lines, warnings } = await saved('writer-notes.' + extension);
    expect(lines).toEqual(['h1: Bericht', 'normal: Erste^1^ und zweite^i^ Stelle.', 'normal: Letzter Satz^2*^.',
      'h1: Anmerkungen', 'normal: ^1^ Eins <site>', 'normal: ^2^ Zwei', extension === 'docx' ? 'normal: *\tEigenes Zeichen' : 'normal: ^*^ Eigenes Zeichen', 'normal: ^i^ Am Ende']);
    expect(warnings).toContain(NOTES_AT_END);
  });
  it('keeps the number formats and the links of the notes in a Word file', async () => {
    const link = (id: string) => `<w:hyperlink r:id="${id}">${run('page')}</w:hyperlink>`, target = (url: string) => `<Relationships><Relationship Id="rId1" Type="${relation}/hyperlink" Target="${url}" TargetMode="External"/></Relationships>`;
    const { lines } = await docx(p(run('a') + reference(5) + run('b') + reference(2, 'endnote') + run('c') + reference(6)) + '<w:sectPr><w:footnotePr><w:numFmt w:val="upperLetter"/><w:numStart w:val="26"/></w:footnotePr></w:sectPr>',
      { footnote: note(6, run(' six')) + note(5, run(' five ') + link('rId1')), endnote: note(2, run(' two'), 'endnote') }, { 'word/_rels/footnotes.xml.rels': target('https://example.org/') });
    expect(lines).toEqual(['normal: a^Z^b^i^c^AA^', 'h1: Notes', 'normal: ^Z^ five <page>', 'normal: ^AA^ six', 'normal: ^i^ two']);
  });
  it('numbers notes anew when two would have the same number', async () => {
    const { lines, warnings } = await odt(`<text:p>a${odfNote('1', '<text:p>one</text:p>')} b${odfNote('1', '<text:p>two</text:p><text:p>more</text:p>')}</text:p>`);
    expect(lines).toEqual(['normal: a^1^ b^2^', 'h1: Notes', 'normal: ^1^ one', 'normal: ^2^ two', 'normal: more']);
    expect(warnings).toContain(NOTES_RENUMBERED);
    const word = await docx(p(run('a') + reference(1)) + '<w:sectPr><w:footnotePr><w:numRestart w:val="eachPage"/></w:footnotePr></w:sectPr>', { footnote: note(1, run(' one')) });
    expect(word.warnings).toContain(NOTES_RENUMBERED);
  });
  it('keeps a note that came or went with a tracked change', async () => {
    const change = (kind: string, content: string) => `<w:${kind} w:id="9" w:author="A" w:date="2026-01-01T00:00:00Z">${content}</w:${kind}>`;
    const { lines } = await docx(p(run('a') + change('ins', reference(1)) + change('del', reference(2))), { footnote:
      `<w:footnote w:id="1"><w:p>${change('ins', '<w:r><w:footnoteRef/></w:r>')}${change('ins', '<w:r><w:tab/><w:t>new</w:t></w:r>')}</w:p></w:footnote>` + note(2, run(' old')) });
    expect(lines).toEqual(['normal: a[insertion ^1^][deletion ^2^]', 'h1: Notes', 'normal: [insertion ^1^][insertion  new]', 'normal: ^2^ old']);
    const region = (kind: string, text = '') => `<text:changed-region text:id="${kind}"><text:${kind}><office:change-info><dc:creator>A</dc:creator><dc:date>2026-01-01T00:00:00</dc:date></office:change-info>${text}</text:${kind}></text:changed-region>`;
    expect((await odt(`<text:tracked-changes>${region('insertion')}${region('deletion', `<text:p>gone${odfNote('2', '<text:p>old</text:p>')}</text:p>`)}</text:tracked-changes><text:p>a<text:change-start text:change-id="insertion"/>b${odfNote('1', '<text:p>new</text:p>')}<text:change-end text:change-id="insertion"/>c<text:change text:change-id="deletion"/></text:p>`)).lines.slice(1))
      .toEqual(['h1: Notes', 'normal: ^2^ old', 'normal: ^1^ new']);
  });
  it('reads a note in a table, a note of several paragraphs and one without a number of its own', async () => {
    const { lines } = await docx(`<w:tbl><w:tr><w:tc>${p(run('cell') + reference(1, 'footnote', '<w:t>after</w:t>'))}</w:tc></w:tr></w:tbl>` + p(run('end')), { footnote: `<w:footnote w:id="1">${p(run('first'))}${p(run('second'))}</w:footnote>` });
    expect(lines).toEqual(['normal: cell^1^after', 'normal: end', 'h1: Notes', 'normal: ^1^ first', 'normal: second']);
  });
  it('refuses a note that is missing, inside a comment, or holds unsupported content', async () => {
    await expect(docx(p(reference(3)), { footnote: note(1, run('x')) })).rejects.toThrow('a missing Word footnote');
    await expect(docx(p(reference(3)))).rejects.toThrow('a missing Word footnote');
    await expect(docx(p(reference(1)), { footnote: note(1, '<w:r><w:pict/></w:r>') })).rejects.toThrow('legacy drawings');
    await expect(docx(p(reference(1)), { footnote: note(1, run('x')) }, { 'word/_rels/footnotes.xml.rels': `<Relationships><Relationship Id="rId1" Type="${relation}/image" Target="https://example.org/a.png" TargetMode="External"/></Relationships>` })).rejects.toThrow('an external resource reference');
    await expect(odt(`<text:p>a<office:annotation><text:p>b${odfNote('1', '<text:p>c</text:p>')}</text:p></office:annotation></text:p>`)).rejects.toThrow('footnotes inside notes or comments');
  });
});

describe('tables of contents', () => {
  it.each(['docx', 'odt'])('keeps the entries and page numbers of a Writer file (%s)', async extension => {
    const { lines, warnings } = await saved('writer-contents.' + extension);
    expect(lines.slice(1)).toEqual(['normal: Report\t1', 'normal: Part\t1', 'normal: ', 'h1: Report', 'normal: Text.', 'h2: Part', 'normal: More.']);
    expect(lines[0]).toMatch(/: Table of Contents$/);
    expect(warnings).toContain(CONTENTS_TEXT);
  });
  it('reads one as Word writes it, with a field for each page number', async () => {
    const mark = (kind: string, inside = '') => `<w:r><w:fldChar w:fldCharType="${kind}">${inside}</w:fldChar></w:r>`, code = (text: string) => `<w:r><w:instrText xml:space="preserve"> ${text} </w:instrText></w:r>`;
    const entry = (text: string, page: string) => `<w:hyperlink w:anchor="_Toc1">${run(text)}<w:r><w:tab/></w:r>${mark('begin', '<w:fldData>AAAA</w:fldData>')}${code('PAGEREF _Toc1 \\h')}${mark('separate')}<w:r><w:rPr><w:webHidden/></w:rPr><w:t>${page}</w:t></w:r>${mark('end')}</w:hyperlink>`;
    const { lines, warnings } = await docx(`<w:sdt><w:sdtPr><w:docPartObj><w:docPartGallery w:val="Table of Contents"/></w:docPartObj></w:sdtPr><w:sdtContent>${p(run('Contents'), 'TOCHeading')}${p(mark('begin') + code('TOC \\o "1-3" \\h \\z \\u') + mark('separate') + entry('One', '1'), 'TOC1')}${p(entry('Two', '12'), 'TOC1')}${p(mark('end'))}</w:sdtContent></w:sdt>` + p(run('One'), 'Heading1'));
    expect(lines).toEqual(['normal: Contents', 'normal: One\t1', 'normal: Two\t12', 'normal: ', 'h1: One']);
    expect(warnings).toEqual(expect.arrayContaining([CONTENTS_TEXT, FIELD_TEXT, INTERNAL_LINK]));
    expect(warnings.join()).not.toContain('text effects');
  });
  it('still refuses other boxes and fields', async () => {
    await expect(docx(`<w:sdt><w:sdtContent>${p(run('x'))}</w:sdtContent></w:sdt>`)).rejects.toThrow('content controls');
    await expect(docx(p('<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>TOC</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>' + run('x')))).rejects.toThrow('advanced fields');
  });
});
