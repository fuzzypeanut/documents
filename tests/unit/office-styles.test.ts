import JSZip from 'jszip';
import { EditorState } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';
import { describe, expect, it } from 'vitest';
import { decideChanges, pendingChanges } from '../../src/engine/review';
import { docxFormat } from '../../src/integration/office/docx';
import { odtFormat } from '../../src/integration/office/odt';
import { docFromJSON, type CommentThread } from '../../src/model/document';

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const relation = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const style = (id: string, name: string, text = '', base = 'Normal') => `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/>${id === base ? '' : `<w:basedOn w:val="${base}"/>`}<w:rPr>${text}</w:rPr></w:style>`;
/** The styles of a new Word document. Heading 4 takes its size from the document defaults. */
const styles = `<w:styles xmlns:w="${word}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>` +
  style('Normal', 'Normal') + style('Heading1', 'heading 1', '<w:rFonts w:ascii="Calibri Light"/><w:color w:val="2F5496"/><w:sz w:val="32"/>') +
  style('Heading4', 'heading 4', '<w:rFonts w:ascii="Calibri Light"/><w:i/><w:color w:val="2F5496"/>') + style('Quote', 'Quote', '<w:i/><w:shd w:fill="FFEEAA"/>') + style('Plain', 'Plain') + '</w:styles>';

type Result = { doc: PMNode; comments: CommentThread[]; warnings: string };
async function read(format: typeof docxFormat, bytes: ArrayBuffer): Promise<Result> {
  const result = await format.import!({ size: bytes.byteLength, arrayBuffer: async () => bytes } as unknown as File, 'sample.' + format.extension);
  return { doc: docFromJSON(result.content), comments: result.comments ?? [], warnings: result.warnings!.join(' ') };
}
async function docx(body: string) {
  const zip = new JSZip();
  zip.file('word/document.xml', `<w:document xmlns:w="${word}" xmlns:r="${relation}"><w:body>${body}</w:body></w:document>`);
  zip.file('word/styles.xml', styles);
  zip.file('word/numbering.xml', `<w:numbering xmlns:w="${word}"><w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num></w:numbering>`);
  zip.file('word/_rels/document.xml.rels', `<Relationships><Relationship Id="r1" Type="${relation}/hyperlink" Target="https://example.org/" TargetMode="External"/>${body.includes('commentRange') ? `<Relationship Id="r2" Type="${relation}/comments" Target="comments.xml"/>` : ''}</Relationships>`);
  zip.file('word/comments.xml', `<w:comments xmlns:w="${word}"><w:comment w:id="0" w:author="A"><w:p><w:r><w:t>Note</w:t></w:r></w:p></w:comment></w:comments>`);
  return read(docxFormat, await zip.generateAsync({ type: 'arraybuffer' }));
}
async function reopen(format: typeof docxFormat, { doc, comments }: Result) {
  const blob = await format.export!({ title: 'Sample', doc, comments: comments.map(comment => ({ ...comment, authorName: 'A', createdAt: 1 })) } as Parameters<NonNullable<typeof format.export>>[0]) as Blob;
  const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
  return read(format, bytes);
}

const by = 'w:id="1" w:author="A" w:date="2024-01-01T00:00:00Z"';
const run = (text: string, props = '', tag = 't') => `<w:r><w:rPr>${props}</w:rPr><w:${tag} xml:space="preserve">${text}</w:${tag}></w:r>`;
const paragraph = (now: string, content: string, before?: string, extra = '') => `<w:p><w:pPr>${now && `<w:pStyle w:val="${now}"/>`}${extra}${before === undefined ? '' :
  `<w:pPrChange ${by}><w:pPr>${before && `<w:pStyle w:val="${before}"/>`}${extra}</w:pPr></w:pPrChange>`}</w:pPr>${content}</w:p>`;
const plain = (doc: PMNode) => JSON.parse(JSON.stringify(doc.toJSON(), (key, value) => ['id', 'actor'].includes(key) ? undefined : value)).content;
const decide = (doc: PMNode, accept: boolean) => {
  const state = EditorState.create({ doc });
  return state.apply(decideChanges(state, accept)!).doc;
};

/** Paragraph contents, with what stays after accepting and rejecting everything. */
const contents: Record<string, [string, string?, string?]> = {
  'plain text': [run('Heading text')],
  'a bold word': [run('One ') + run('bold', '<w:b/>') + run(' word')],
  'text that sets its own size and color': [run('One ') + run('own', '<w:sz w:val="40"/><w:color w:val="C00000"/>') + run(' word')],
  'raised text': [run('E = mc') + run('2', '<w:vertAlign w:val="superscript"/>')],
  'a tab': ['<w:r><w:t>1</w:t><w:tab/><w:t>One</w:t></w:r>'],
  'a line break': [run('One') + '<w:r><w:br/></w:r>' + run('Two')],
  'a link': [run('See ') + `<w:hyperlink r:id="r1">${run('this')}</w:hyperlink>` + run(' page')],
  'a comment': ['<w:commentRangeStart w:id="0"/>' + run('One') + '<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r>' + run(' word')],
  'an inserted word': [run('One ') + `<w:ins ${by}>${run('new ')}</w:ins>` + run('word'), run('One new word'), run('One word')],
  'only inserted text': [`<w:ins ${by}>${run('All new')}</w:ins>`, run('All new'), ''],
  'a deleted word': [run('One ') + `<w:del ${by}>${run('old ', '', 'delText')}</w:del>` + run('word'), run('One word'), run('One old word')],
  'other tracked formatting': [run('One ') + run('bold', `<w:b/><w:rPrChange ${by}><w:rPr/></w:rPrChange>`) + run(' word'), run('One ') + run('bold', '<w:b/>') + run(' word'), run('One bold word')],
  'no text': [''],
};
contents['all of these'] = ['plain text', 'a bold word', 'a tab', 'a line break', 'a link', 'a comment', 'an inserted word', 'a deleted word', 'other tracked formatting']
  .reduce<[string, string, string]>((all, name) => all.map((part, index) => part + (contents[name][index] ?? contents[name][0])) as [string, string, string], ['', '', '']);

/** The file must open, both answers must give the untracked look, and a saved copy must hold the same decisions. */
async function check(body: string, accepted: string, rejected: string) {
  const source = await docx(body);
  const expected = [decide(source.doc, false), decide(source.doc, true)].map(plain);
  expect(expected[1]).toEqual(plain((await docx(accepted)).doc));
  expect(expected[0]).toEqual(plain((await docx(rejected)).doc));
  for (const format of [docxFormat, odtFormat]) {
    const copy = await reopen(format, source);
    expect(plain(copy.doc), format.id).toEqual(plain(source.doc));
    expect(pendingChanges(copy.doc)).toHaveLength(pendingChanges(source.doc).length);
    expect(copy.comments.map(comment => [comment.quote, comment.anchor])).toEqual(source.comments.map(comment => [comment.quote, comment.anchor]));
    for (const accept of [false, true]) expect(plain(decide(copy.doc, accept)), `${format.id} ${accept}`).toEqual(expected[Number(accept)]);
  }
  return source;
}

describe('a tracked paragraph style change', () => {
  for (const [now, before] of [['Heading1', ''], ['', 'Heading1'], ['Heading4', ''], ['Heading1', 'Heading4'], ['Quote', ''], ['', 'Quote']])
    for (const [name, [content, accepted = content, rejected = content]] of Object.entries(contents))
      it(`from ${before || 'Normal'} to ${now || 'Normal'} survives with ${name}`, async () => {
        const after = paragraph('', run('After'));
        await check(paragraph(now, content, before) + after, paragraph(now, accepted) + after, paragraph(before, rejected) + after);
      });

  it('is one decision for each paragraph, and either can be decided alone', async () => {
    const [first, second] = [contents['a bold word'][0], run('Second')];
    const { doc } = await check(paragraph('Heading1', first, '') + paragraph('Heading1', second, ''),
      paragraph('Heading1', first) + paragraph('Heading1', second), paragraph('', first) + paragraph('', second));
    const changes = pendingChanges(doc);
    expect(changes).toHaveLength(2);
    const state = EditorState.create({ doc });
    const one = decideChanges(state, false, changes[0].change.id)!.doc;
    expect(plain(one)[0]).toEqual(plain((await docx(paragraph('', first))).doc)[0]);
    expect(plain(one)[1]).toEqual(plain(doc)[1]);
  });

  it('saves and opens again after any one decision', async () => {
    for (const [now, before] of [['Heading1', ''], ['', 'Heading1'], ['Quote', '']]) {
      const source = await docx(paragraph(now, contents['all of these'][0], before) + paragraph('', run('After')));
      for (const { change } of pendingChanges(source.doc)) for (const accept of [false, true]) {
        const doc = decideChanges(EditorState.create({ doc: source.doc }), accept, change.id)!.doc;
        for (const format of [docxFormat, odtFormat]) expect(plain((await reopen(format, { ...source, doc, comments: [] })).doc), `${now} ${change.kind} ${accept} ${format.id}`).toEqual(plain(doc));
      }
    }
  });

  it('survives in a list and beside a tracked paragraph break', async () => {
    const number = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>';
    await check(paragraph('Quote', run('Item'), '', number), paragraph('Quote', run('Item'), undefined, number), paragraph('', run('Item'), undefined, number));
    const mark = `<w:rPr><w:ins ${by}/></w:rPr>`;
    await check(paragraph('Heading1', run('One'), '').replace('<w:pPrChange', mark + '<w:pPrChange') + paragraph('', run('Two')),
      paragraph('Heading1', run('One')) + paragraph('', run('Two')), paragraph('', run('One') + run('Two')));
  });

  it('opens again after Documents saves a heading in the body size', async () => {
    const source = await docx(paragraph('Heading4', run('Head', '<w:sz w:val="22"/>'), '') + paragraph('', run('Body')));
    for (const format of [docxFormat, odtFormat]) expect(plain((await reopen(format, await reopen(format, source))).doc)).toEqual(plain(source.doc));
  });

  it('keeps text that turns off formatting of its new style', async () => {
    const upright = run('One ') + run('upright', '<w:i w:val="0"/><w:shd w:fill="auto"/>');
    for (const now of ['Quote', 'Heading4']) await check(paragraph(now, upright, ''), paragraph(now, upright), paragraph('', upright));
    // The editor cannot tell this from text that follows the new style.
    expect((await docx(paragraph('', upright, 'Quote'))).warnings).toContain('Some text sets formatting');
  });

  it('says so when both styles look the same, or when text repeats its style', async () => {
    const same = await docx(paragraph('Plain', run('Text'), ''));
    expect(pendingChanges(same.doc)).toHaveLength(0);
    expect(same.warnings).toContain('look the same in the editor is not kept');
    expect((await docx(paragraph('Normal', run('Text'), ''))).warnings).not.toContain('look the same');
    expect((await docx(paragraph('Heading1', run('Text', '<w:sz w:val="32"/>'), ''))).warnings).toContain('Some text sets formatting');
  });

  it('names the safe order when its paragraph also has tracked text formatting', async () => {
    const [bold, , rejected] = contents['other tracked formatting'];
    const source = await docx(paragraph('Heading1', bold, '') + paragraph('', run('After')));
    const warning = 'reject the text formatting first';
    expect(source.warnings).toContain(warning);
    expect((await docx(paragraph('Heading1', bold) + paragraph('Heading1', contents['an inserted word'][0], ''))).warnings).not.toContain(warning);
    for (const format of [docxFormat, odtFormat]) {
      const copy = await reopen(format, source);
      expect(copy.warnings).toContain(warning);
      let state = EditorState.create({ doc: copy.doc });
      for (const text of [true, false]) {
        const { change } = pendingChanges(state.doc).find(item => Array.isArray(item.change.before) === text)!;
        state = state.apply(decideChanges(state, false, change.id)!);
      }
      expect(plain(state.doc)).toEqual(plain((await docx(paragraph('', rejected!) + paragraph('', run('After')))).doc));
    }
  });
});
