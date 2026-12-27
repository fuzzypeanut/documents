import JSZip from 'jszip';
import { EditorState } from 'prosemirror-state';
import { describe, expect, it } from 'vitest';
import { decideChanges, pendingChanges } from '../../src/engine/review';
import { docxFormat } from '../../src/integration/office/docx';
import { odtFormat } from '../../src/integration/office/odt';
import { docFromJSON } from '../../src/model/document';

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const relation = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const drawing = 'http://schemas.openxmlformats.org/drawingml/2006';
const odf = Object.entries({ office: 'office', text: 'text', style: 'style', table: 'table', draw: 'drawing', svg: 'svg-compatible', fo: 'xsl-fo-compatible' })
  .map(([prefix, name]) => `xmlns:${prefix}="urn:oasis:names:tc:opendocument:xmlns:${name}:1.0"`).join(' ') +
  ' xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:dc="http://purl.org/dc/elements/1.1/"';

async function open(format: typeof docxFormat, parts: Record<string, string>) {
  const zip = new JSZip();
  for (const [name, data] of Object.entries(parts)) zip.file(name, data);
  const bytes = await zip.generateAsync({ type: 'arraybuffer' });
  const result = await format.import!({ size: bytes.byteLength, arrayBuffer: async () => bytes } as unknown as File, 'sample.' + format.extension);
  return { doc: docFromJSON(result.content), warnings: result.warnings!.join(' ') };
}
const docx = (body: string, parts: Record<string, string> = {}) => open(docxFormat, { 'word/document.xml':
  `<w:document xmlns:w="${word}" xmlns:r="${relation}" xmlns:wp="${drawing}/wordprocessingDrawing" xmlns:a="${drawing}/main" xmlns:pic="${drawing}/picture"><w:body>${body}</w:body></w:document>`, ...parts });
const odt = (body: string, styles = '') => open(odtFormat, { mimetype: 'application/vnd.oasis.opendocument.text', 'content.xml':
  `<office:document-content ${odf}><office:automatic-styles>${styles}</office:automatic-styles><office:body><office:text>${body}</office:text></office:body></office:document-content>` });

const run = (text: string, props = '') => `<w:r><w:rPr>${props}</w:rPr><w:t>${text}</w:t></w:r>`;
const styles = { 'word/styles.xml': `<w:styles xmlns:w="${word}">
  <w:style w:type="paragraph" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:rPr><w:rFonts w:ascii="Calibri Light"/><w:color w:val="2F5496"/><w:sz w:val="32"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:rPr><w:i/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Plain"><w:name w:val="Plain"/></w:style></w:styles>` };
const restyled = (now: string, before: string, content: string) => docx(`<w:p><w:pPr>${now && `<w:pStyle w:val="${now}"/>`}<w:pPrChange w:author="A" w:date="2024-01-01T00:00:00Z"><w:pPr>${before && `<w:pStyle w:val="${before}"/>`}</w:pPr></w:pPrChange></w:pPr>${content}</w:p>`, styles);
const plain = (style: string, content: string) => docx(`<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr>${content}</w:p>`, styles);
const decide = (doc: Awaited<ReturnType<typeof docx>>['doc'], accept: boolean) => {
  const state = EditorState.create({ doc });
  return state.apply(decideChanges(state, accept)!).doc.toJSON().content;
};

describe('tracked Word paragraph styles', () => {
  const content = run('Head') + run(' bold', '<w:b/>');
  for (const [now, before] of [['Heading1', ''], ['', 'Heading1'], ['Quote', 'Normal'], ['', 'Quote'], ['Heading1', 'Quote']])
    it(`restores the look of ${before || 'Normal'} and keeps the look of ${now || 'Normal'}`, async () => {
      const { doc, warnings } = await restyled(now, before, content);
      expect(warnings).toContain('separate paragraph and text formatting decisions');
      expect(decide(doc, true)).toEqual((await plain(now || 'Normal', content)).doc.toJSON().content);
      expect(decide(doc, false)).toEqual((await plain(before || 'Normal', content)).doc.toJSON().content);
    });

  it('says so when both styles look the same', async () => {
    const { doc, warnings } = await restyled('Plain', '', content);
    expect(pendingChanges(doc)).toHaveLength(0);
    expect(warnings).toContain('look the same in the editor is not kept');
    expect((await restyled('Normal', '', content)).warnings).not.toContain('look the same');
  });

  it('refuses a style change it cannot separate from other tracked text', async () => {
    await expect(restyled('Heading1', '', `<w:ins w:author="B">${run('new')}</w:ins>`)).rejects.toThrow('around other tracked text');
  });
});

describe('content the editor cannot show', () => {
  const picture = (crop: string, shape = '') => docx(`<w:p><w:r><w:drawing><wp:inline><wp:extent cx="952500" cy="952500"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="r1"/>${crop}<a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr>${shape}</pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`,
    { 'word/_rels/document.xml.rels': `<Relationships><Relationship Id="r1" Type="${relation}/image" Target="media/missing.png"/></Relationships>` });
  const frame = (clip: string) => odt('<text:p><draw:frame draw:style-name="G2" text:anchor-type="as-char"><draw:image xlink:href="Pictures/missing.png"/></draw:frame></text:p>',
    `<style:style style:name="G1" style:family="graphic"><style:graphic-properties fo:clip="${clip}"/></style:style><style:style style:name="G2" style:family="graphic" style:parent-style-name="G1"/>`);

  it('refuses a cropped image instead of showing the hidden part', async () => {
    await expect(picture('<a:srcRect l="50000"/>')).rejects.toThrow('a cropped image');
    await expect(picture('', '<a:prstGeom prst="ellipse"/>')).rejects.toThrow('a cropped image');
    for (const clip of ['rect(1in, 0in, 0in, 0in)', 'rect(0cm, 0cm, 0cm, 0.01cm)', 'something(new)']) await expect(frame(clip)).rejects.toThrow('a cropped image');
    // These pass the crop check and stop at the image file, which the sample leaves out.
    await expect(picture('<a:srcRect/>', '<a:prstGeom prst="rect"/>')).rejects.toThrow('image is missing');
    await expect(picture('<a:srcRect l="0" t="0" r="0" b="0"/>')).rejects.toThrow('image is missing');
    for (const clip of ['rect(0in, 0in, 0in, 0in)', 'rect(0cm 0cm 0cm 0cm)', 'auto']) await expect(frame(clip)).rejects.toThrow('image is missing');
  });

  it('refuses hidden text instead of showing it', async () => {
    await expect(docx(`<w:p>${run('secret', '<w:vanish/>')}</w:p>`)).rejects.toThrow('hidden text');
    await expect(docx(`<w:p>${run('shown', '<w:vanish w:val="0"/>')}</w:p>`)).resolves.toBeTruthy();
    await expect(odt('<text:p><text:span text:style-name="T1">secret</text:span></text:p>',
      '<style:style style:name="T1" style:family="text"><style:text-properties text:display="none"/></style:style>')).rejects.toThrow('hidden text');
  });

  it('refuses table content it would drop', async () => {
    const row = `<w:tr><w:tc><w:p>${run('kept')}</w:p></w:tc></w:tr>`;
    await expect(docx(`<w:tbl>${row}<w:customXml>${row}</w:customXml></w:tbl>`)).rejects.toThrow('unsupported Word table content');
    await expect(docx(`<w:tbl><w:tr><w:tc><w:p/></w:tc><w:customXml><w:tc><w:p/></w:tc></w:customXml></w:tr></w:tbl>`)).rejects.toThrow('unsupported Word table content');
    await expect(odt('<table:table><table:table-header-rows><text:p>lost</text:p></table:table-header-rows></table:table>')).rejects.toThrow('unsupported table structure');
  });

  it('warns about formatting it drops', async () => {
    for (const props of ['<w:pBdr><w:top w:val="single"/></w:pBdr>', '<w:shd w:fill="FF0000"/>', '<w:tabs><w:tab w:pos="900"/></w:tabs>'])
      expect((await docx(`<w:p><w:pPr>${props}</w:pPr>${run('x')}</w:p>`)).warnings).toContain('Paragraph borders, shading, tab stops');
    expect((await docx(`<w:p>${run('x', '<w:highlight w:val="yellow"/>')}</w:p>`)).warnings).toContain('highlight colors are not kept');
    expect((await docx(`<w:p><w:hyperlink r:id="r1" w:anchor="part">${run('x')}</w:hyperlink></w:p>`,
      { 'word/_rels/document.xml.rels': `<Relationships><Relationship Id="r1" Type="${relation}/hyperlink" Target="https://example.org/" TargetMode="External"/></Relationships>` })).warnings).toContain('position within it');
    const styled = await odt('<text:p text:style-name="P1"><text:span text:style-name="T1">x</text:span></text:p>',
      '<style:style style:name="P1" style:family="paragraph"><style:paragraph-properties fo:border="1pt solid #000000"/></style:style><style:style style:name="T1" style:family="text"><style:text-properties fo:text-transform="uppercase"/></style:style>');
    expect(styled.warnings).toContain('Paragraph borders, shading and tab stops');
    expect(styled.warnings).toContain('text effects');
    expect((await docx(`<w:p>${run('x')}</w:p>`)).warnings).toBe('');
  });
});

describe('OpenDocument deletions that cross paragraphs', () => {
  const region = (id: string, content: string, kind = 'deletion') => `<text:changed-region text:id="${id}"><text:${kind}><office:change-info><dc:creator>A</dc:creator><dc:date>2024-01-01T00:00:00Z</dc:date></office:change-info>${content}</text:${kind}></text:changed-region>`;
  const point = (id: string) => `<text:change text:change-id="${id}"/>`;
  const texts = (content: any[]): string[] => content.flatMap(node => node.type === 'paragraph' ? [(node.content ?? []).map((part: any) => part.text).join('')] : texts(node.content));

  it('puts several deletions in one paragraph back in order', async () => {
    const { doc } = await odt(`<text:tracked-changes>${['1', '2', '3'].map(n => region('c' + n, `<text:p>a${n}</text:p><text:p>m${n}</text:p><text:p>b${n}</text:p>`)).join('')}</text:tracked-changes><text:p>w${point('c1')}x${point('c2')}y${point('c3')}z</text:p><text:p>end</text:p>`);
    expect(texts(decide(doc, true))).toEqual(['wxyz', 'end']);
    expect(texts(decide(doc, false))).toEqual(['wa1', 'm1', 'b1xa2', 'm2', 'b2ya3', 'm3', 'b3z', 'end']);
  });

  it('keeps what follows a deletion of list items after its last item', async () => {
    const list = '<text:list-style style:name="L"><text:list-level-style-bullet text:level="1" text:bullet-char="•"/></text:list-style>';
    const { doc } = await odt(`<text:tracked-changes>${region('c1', '<text:list><text:list-item><text:p>a</text:p></text:list-item><text:list-item><text:p>m</text:p></text:list-item><text:list-item><text:p>b</text:p></text:list-item></text:list>')}</text:tracked-changes><text:list text:style-name="L"><text:list-item><text:p>x${point('c1')}y</text:p><text:p>second</text:p></text:list-item><text:list-item><text:p>last</text:p></text:list-item></text:list>`, list);
    const items = (accept: boolean) => decide(doc, accept)[0].content.map((item: any) => texts(item.content));
    expect(items(true)).toEqual([['xy', 'second'], ['last']]);
    expect(items(false)).toEqual([['xa'], ['m'], ['by', 'second'], ['last']]);
  });

  it('keeps a deletion inside an insertion that crosses paragraphs', async () => {
    const { doc } = await odt(`<text:tracked-changes>${region('i1', '', 'insertion')}${region('c1', '<text:p>g</text:p><text:p>h</text:p>')}</text:tracked-changes><text:p>a<text:change-start text:change-id="i1"/>b</text:p><text:p>c<text:change-end text:change-id="i1"/>d${point('c1')}e</text:p>`);
    expect(texts(decide(doc, true))).toEqual(['ab', 'cde']);
    expect(texts(decide(doc, false))).toEqual(['adg', 'he']);
  });
});
