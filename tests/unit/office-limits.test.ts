import JSZip from 'jszip';
import { TableMap } from 'prosemirror-tables';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { docxFormat } from '../../src/integration/office/docx';
import { odtFormat } from '../../src/integration/office/odt';
import { byteLength, checkUpload, ImportBudget, truncateBytes } from '../../src/integration/office/limits';
import { attributeImportedReview, importedActor } from '../../src/integration/office/review';
import { grid } from '../../src/integration/office/table';
import { schema } from '../../src/model/schema';

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const relation = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const odf = Object.entries({ office: 'office', text: 'text', style: 'style', table: 'table', fo: 'xsl-fo-compatible' })
  .map(([prefix, name]) => `xmlns:${prefix}="urn:oasis:names:tc:opendocument:xmlns:${name}:1.0"`).join(' ');
const p = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;

async function open(format: typeof docxFormat, parts: Record<string, string>) {
  const zip = new JSZip();
  for (const [name, data] of Object.entries(parts)) zip.file(name, data);
  const bytes = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' });
  return format.import!({ size: bytes.byteLength, arrayBuffer: async () => bytes } as unknown as File, 'sample.' + format.extension);
}
const docx = (body: string, parts: Record<string, string> = {}) => open(docxFormat, {
  'word/document.xml': `<w:document xmlns:w="${word}" xmlns:r="${relation}"><w:body>${body}</w:body></w:document>`, ...parts });
const odt = (body: string) => open(odtFormat, { mimetype: 'application/vnd.oasis.opendocument.text',
  'content.xml': `<office:document-content ${odf}><office:body><office:text>${body}</office:text></office:body></office:document-content>` });
const links = (type: string, target: string, mode = '') => ({ 'word/_rels/document.xml.rels':
  `<Relationships><Relationship Id="r1" Type="${relation}/${type}" Target="${target}"${mode}/></Relationships>` });

afterEach(() => vi.restoreAllMocks());

describe('Office import limits', () => {
  it('counts elements before it parses them', async () => {
    const parser = vi.spyOn(DOMParser.prototype, 'parseFromString');
    await expect(docx('<w:p/>'.repeat(100_001))).rejects.toThrow('structural limits');
    expect(parser).not.toHaveBeenCalled();
  });

  it('charges every part of a package to one budget', () => {
    const budget = new ImportBudget();
    for (let part = 0; part < 3; part++) budget.parse('<a></a>'.repeat(100_000));
    expect(() => budget.parse('<a/>')).toThrow('structural limits');
  });

  it('charges converted bytes to the import limit', () => {
    const budget = new ImportBudget();
    budget.produce(24 * 1024 * 1024);
    expect(() => budget.produce(1)).toThrow('exceeds the import limit');
  });

  it('refuses property lists that every paragraph would read again', async () => {
    await expect(docx(p('Text'), { 'word/styles.xml': `<w:styles xmlns:w="${word}"><w:style w:styleId="Normal"><w:rPr>${'<w:b/>'.repeat(101)}</w:rPr></w:style></w:styles>` }))
      .rejects.toThrow('structural limits');
  });

  it('measures a table before it allocates the table map', () => {
    const map = vi.spyOn(TableMap, 'get');
    const cell = schema.node('table_cell', { colspan: 100 }, [schema.node('paragraph')]);
    const tall = schema.node('table_cell', { rowspan: 3 }, [schema.node('paragraph')]);
    const table = (...rows: (typeof cell)[][]) => schema.node('table', null, rows.map(cells => schema.node('table_row', null, cells)));
    expect(() => grid(table([cell, cell]))).toThrow('oversized Office table');
    expect(() => grid(table([tall], [cell], [cell]))).toThrow('oversized Office table');
    expect(() => grid(table(...Array.from({ length: 1001 }, () => [cell])))).toThrow('oversized Office table');
    expect(map).not.toHaveBeenCalled();
    expect(grid(table([cell], [cell])).width).toBe(100);
  });

  it('stops a conversion that takes too long', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now += 1000);
    await expect(docx(p('Slow').repeat(100))).rejects.toThrow('takes too long');
    await expect(odt('<text:p>Slow</text:p>'.repeat(100))).rejects.toThrow('takes too long');
  });

  it('lets the browser respond during a long conversion', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const budget = new ImportBudget();
    let responded = false;
    setTimeout(() => { responded = true; });
    for (let part = 0; part < 200 && !responded; part++) { now += 50; await budget.pause(); }
    expect(responded).toBe(true);
  });

  it('reads a header shared by many sections once', async () => {
    const section = '<w:sectPr><w:headerReference w:type="default" r:id="r1"/><w:pgSz w:w="12240" w:h="15840"/></w:sectPr>';
    const header = `<w:hdr xmlns:w="${word}"><w:p>${'<w:r><w:t>a</w:t></w:r>'.repeat(900)}</w:p>${'<w:p/>'.repeat(3000)}</w:hdr>`;
    const result = await docx(`<w:p><w:pPr>${section}</w:pPr></w:p>`.repeat(99) + section, { ...links('header', 'header1.xml'), 'word/header1.xml': header });
    expect((result.content.attrs as any).headerFooter.header.left).toBe('a'.repeat(900));
  });
});

describe('Office text limits count bytes, as the service does', () => {
  it('refuses a converted document that would not fit in an upload', () => {
    const text = (count: number) => ({ type: 'text', text: '漢'.repeat(count) });
    expect(() => checkUpload(text(8 * 1024 * 1024), [])).toThrow('exceeds the import limit');
    expect(() => checkUpload(text(7 * 1024 * 1024), [])).not.toThrow();
  });

  it('never splits a character', () => {
    expect(truncateBytes('ab😀', 5)).toBe('ab');
    expect(truncateBytes('ab😀', 6)).toBe('ab😀');
    expect(byteLength(truncateBytes('漢'.repeat(400), 512))).toBe(510);
  });

  it('refuses a header the service would refuse', async () => {
    const section = '<w:sectPr><w:headerReference w:type="default" r:id="r1"/></w:sectPr>';
    const header = (count: number) => ({ ...links('header', 'header1.xml'), 'word/header1.xml': `<w:hdr xmlns:w="${word}">${p('漢'.repeat(count))}</w:hdr>` });
    await expect(docx(p('Text') + section, header(334))).rejects.toThrow('header or footer that is too long');
    expect((await docx(p('Text') + section, header(333))).title).toBe('sample');
  });

  it('replaces a font name and refuses a link that are too long in bytes', async () => {
    const named = (family: string) => docx(`<w:p><w:r><w:rPr><w:rFonts w:ascii="${family}"/></w:rPr><w:t>Text</w:t></w:r></w:p>`);
    expect(JSON.stringify((await named('漢'.repeat(42))).content)).toContain('漢');
    const long = await named('漢'.repeat(43));
    expect(JSON.stringify(long.content)).not.toContain('漢');
    expect(long.warnings!.join()).toContain('font name was replaced');
    await expect(docx('<w:p><w:hyperlink r:id="r1"><w:r><w:t>Text</w:t></w:r></w:hyperlink></w:p>',
      links('hyperlink', 'https://example.org/' + '漢'.repeat(700), ' TargetMode="External"'))).rejects.toThrow('hyperlink');
  });
});

it('claims every imported change for the importer in one pass', () => {
  const change = (id: string, actor: string, source: string | null = null) => ({ id, actor, source, kind: 'insertion', time: 1 });
  const content: any = { type: 'doc', content: [{ type: 'paragraph', attrs: { breakChange: change('s1', importedActor, 'Author') }, content: [
    { type: 'text', text: 'a', marks: [{ type: 'bold' }, { type: 'reviewChange', attrs: change('s1', importedActor, 'Author') }] },
    { type: 'text', text: 'b', marks: [{ type: 'reviewChange', attrs: change('s2', importedActor) }] },
    { type: 'text', text: 'c', marks: [{ type: 'reviewChange', attrs: change('s3', 'me') }] }] }] };
  const paragraph: any = attributeImportedReview(content, 'me').content![0];
  const marks = paragraph.content.map((node: any) => node.marks.at(-1).attrs);
  expect(marks.map((mark: any) => [mark.actor, mark.source])).toEqual([['me', 'Author'], ['me', 'Imported reviewer'], ['me', null]]);
  expect(paragraph.attrs.breakChange.id).toBe(marks[0].id);
  expect(new Set(marks.map((mark: any) => mark.id)).size).toBe(3);
  expect(paragraph.content[0].marks[0]).toEqual({ type: 'bold' });
});
