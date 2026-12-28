import { expect, test, type Page } from '@playwright/test';
import JSZip from 'jszip';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { blank, docJSON, menu } from './fixtures';

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const relations = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const kinds = ['docx', 'odt'] as const;
type Json = any;

const text = (value: string, marks: Json[] = []) => ({ type: 'text', ...(marks.length && { marks }), text: value });
const plain = { style: 'normal', align: null, indent: 0, firstIndent: 0, rightIndent: 0, lineHeight: null, spaceBefore: null, spaceAfter: null };
const paragraph = (value: string, attrs: Json = {}) => ({ type: 'paragraph', attrs, ...(value && { content: [text(value)] }) });
const list = (type: string, attrs: Json, ...items: Json[][]) => ({ type, attrs, content: items.map(content => ({ type: 'list_item', content })) });
let sequence = 0;
const change = (kind: string, before: Json = null) => ({ id: 's' + (++sequence).toString(16).padStart(16, '0'), actor: 'editor', time: 1733000000000, kind, source: 'Reviewer', before });

/** Drop what an import must reassign. Everything else has to survive. */
const comparable = (value: Json) => JSON.parse(JSON.stringify(value, (key, item) => ['id', 'actor'].includes(key) ? undefined : item));

async function open(page: Page, content: Json[], attrs: Json = {}, title = 'Source') {
  const bundle = { format: 'fuzzypeanut-document', formatVersion: 1, title, content: { type: 'doc', attrs, content }, comments: [] };
  await page.locator('#fp-import-input').setInputFiles({ name: title + '.fpdoc', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(bundle)) });
  await expect(page.locator('#fp-title-input')).toHaveValue(title);
}
async function reopen(page: Page, buffer: Buffer, name: string, kind: string) {
  await page.locator('#fp-import-input').setInputFiles({ name: name + '.' + kind, mimeType: 'application/octet-stream', buffer });
  await expect(page.locator('#fp-title-input')).toHaveValue(name);
}
async function save(page: Page, kind: 'docx' | 'odt', name: string) {
  const downloading = page.waitForEvent('download');
  await menu(page, 'File', 'Download', kind === 'docx' ? 'Word document (.docx)' : 'OpenDocument text (.odt)');
  const buffer = await readFile((await (await downloading).path())!);
  if (process.env.OFFICE_OUTPUT) await writeFile(join(process.env.OFFICE_OUTPUT, name + '.' + kind), buffer);
  return buffer;
}
const decide = (page: Page, accept: boolean) => page.evaluate(value => (window as any).fpDocs.resolveChange(value), accept);

/** The file must hold the same document, and accepting or rejecting must give the same result before and after. */
async function roundTrips(page: Page, kind: 'docx' | 'odt', name: string, content: Json[], attrs: Json = {}) {
  await blank(page);
  page.on('dialog', dialog => dialog.accept());
  await open(page, content, attrs);
  const source = comparable(await docJSON(page));
  const buffer = await save(page, kind, name);
  await reopen(page, buffer, name, kind);
  expect(comparable(await docJSON(page))).toEqual(source);
  for (const accept of [true, false]) {
    await open(page, content, attrs, 'Expected ' + accept);
    await decide(page, accept);
    const expected = comparable(await docJSON(page));
    expect(JSON.stringify(expected)).not.toContain('"kind"');
    await reopen(page, buffer, name + '-' + accept, kind);
    await decide(page, accept);
    expect(comparable(await docJSON(page))).toEqual(expected);
  }
}

const paper = (size: string, orientation = 'portrait') => ({ size, orientation, margins: { top: 72, right: 60, bottom: 72, left: 48 }, color: '#ffffff' });

for (const kind of kinds) {
  test(kind + ' keeps paragraph, list, cell and page setup decisions reversible', async ({ page }) => {
    await roundTrips(page, kind, 'properties', [
      paragraph('Centered and indented', { align: 'center', indent: 18, spaceAfter: 6, formatChange: change('formatting', { ...plain, style: 'h2', rightIndent: 12 }) }),
      { ...paragraph('', { align: 'right', formatChange: change('formatting', plain) }), content: [text('Edited '), text('twice', [{ type: 'reviewChange', attrs: change('insertion') }])] },
      paragraph('', { indent: 36, formatChange: change('formatting', plain) }),
      list('bullet_list', { listStyle: 'disc' }, [paragraph('First')],
        [paragraph('Was plain', { formatChange: change('formatting', { ...plain, list: null }) })], [paragraph('Last')]),
      paragraph('Between'),
      paragraph('Was numbered', { formatChange: change('formatting', { ...plain, list: { type: 'ordered_list', listStyle: 'decimal', order: 4 } }) }),
      { type: 'table', content: [{ type: 'table_row', content: [
        { type: 'table_cell', attrs: { background: '#ffeeaa', formatChange: change('formatting', { background: null }) }, content: [paragraph('Shaded')] },
        { type: 'table_cell', attrs: { background: '#ddeeff' }, content: [paragraph('Steady')] },
      ] }] },
      { type: 'page_break', attrs: { section: paper('a4', 'landscape'), formatChange: change('formatting', { page: paper('a4') }) } },
      paragraph('Appendix'),
    ], { page: paper('letter'), formatChange: change('formatting', { page: paper('legal') }) });
  });

  test(kind + ' keeps tracked paragraph styles and their text formatting reversible', async ({ page }) => {
    const calibri = { type: 'fontFamily', attrs: { family: 'Calibri' } };
    const light = [{ type: 'fontFamily', attrs: { family: 'Calibri Light' } }, { type: 'fontSize', attrs: { size: 16 } }, { type: 'color', attrs: { color: '#2F5496' } }];
    const restyle = { ...plain, text: { before: [calibri], after: [...light].sort((a, b) => a.type < b.type ? -1 : 1) } };
    await roundTrips(page, kind, 'styles', [
      { type: 'paragraph', attrs: { style: 'h1', formatChange: change('formatting', restyle) }, content: [
        text('Part 1\tScope and ', light), text('bold', [{ type: 'bold' }, ...light]), text(' terms', light), { type: 'hard_break' },
        text('own size ', [light[0], { type: 'fontSize', attrs: { size: 22 } }, light[2]]),
        text('added', [...light, { type: 'reviewChange', attrs: change('insertion') }]), text('removed', [...light, { type: 'reviewChange', attrs: change('deletion') }]) ] },
      { type: 'paragraph', content: [text('Body', [calibri])] },
    ]);
  });
  test(kind + ' keeps a proposed table and rows reversible', async ({ page }) => {
    const row = (value: string, kind?: string) => ({ type: 'table_row', attrs: { rowChange: kind ? change(kind) : null }, content: [{ type: 'table_cell', content: [paragraph(value)] }] });
    await roundTrips(page, kind, 'tables', [
      { type: 'table', content: [row('Kept'), row('Inserted', 'insertion'), row('Deleted', 'deletion')] },
      paragraph('Between'),
      { type: 'table', content: [row('New one', 'insertion'), row('New two', 'insertion')] },
      paragraph('End'),
    ]);
  });

  test(kind + ' keeps list items and headings that a reviewer split or joined', async ({ page }) => {
    await roundTrips(page, kind, 'breaks', [
      paragraph('Heading', { style: 'h1', breakChange: change('insertion') }), paragraph('split off', { style: 'h1' }),
      paragraph('Alpha', { breakChange: change('deletion') }), paragraph('Beta', { breakChange: change('deletion') }), paragraph('Gamma'),
      list('ordered_list', { listStyle: 'decimal', order: 3 }, [paragraph('One', { breakChange: change('insertion') })],
        [paragraph('Two')], [paragraph('Three', { breakChange: change('deletion') })], [paragraph('Four')]),
      paragraph('End'),
    ]);
  });

  test(kind + ' keeps nested lists, named styles and headers across sections', async ({ page }) => {
    await roundTrips(page, kind, 'structure', [
      ...['title', 'subtitle', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map(style => paragraph('Style ' + style, { style })),
      list('ordered_list', { listStyle: 'decimal', order: 1 },
        [paragraph('Scope'), list('ordered_list', { listStyle: 'decimal', order: 1 }, [paragraph('Included'), list('bullet_list', { listStyle: 'disc' }, [paragraph('Detail')])], [paragraph('Excluded')])],
        [paragraph('Term')]),
      list('ordered_list', { listStyle: 'upper-roman', order: 2 }, [paragraph('Second part', { indent: 18 })]),
      list('bullet_list', { listStyle: 'arrow' }, [paragraph('Arrow')]),
      { type: 'page_break', attrs: { section: paper('a4', 'landscape') } },
      paragraph('Schedule'),
    ], { page: paper('letter'), headerFooter: { header: { left: 'Contract', center: '', right: 'Draft' }, footer: { left: '', center: 'Page {page} of {pages}', right: '' },
      headerMargin: 30, footerMargin: 40, differentFirstPage: true, firstHeader: { left: 'Cover', center: '', right: '' }, firstFooter: { left: '', center: '', right: '' }, startNumber: 1 } });
  });
}

async function wordFile(body: string, parts: Record<string, string> = {}, links = '') {
  const zip = new JSZip();
  zip.file('word/document.xml', `<w:document xmlns:w="${word}" xmlns:r="${relations}"><w:body>${body}</w:body></w:document>`);
  for (const [name, value] of Object.entries(parts)) zip.file('word/' + name, value);
  if (links) zip.file('word/_rels/document.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${links}</Relationships>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}
const by = 'w:author="Reviewer" w:date="2025-06-12T12:00:00Z"';
const run = (value: string) => `<w:r><w:t xml:space="preserve">${value}</w:t></w:r>`;

test('Word row insertions, comment anchors and mark formatting open as Word writes them', async ({ page }) => {
  await blank(page);
  const messages: string[] = [];
  page.on('dialog', dialog => { messages.push(dialog.message()); void dialog.accept(); });
  const cell = (inner: string) => `<w:tc><w:tcPr><w:tcW w:w="100" w:type="dxa"/></w:tcPr>${inner}</w:tc>`;
  const buffer = await wordFile(
    `<w:p><w:pPr><w:rPr><w:b/><w:rPrChange w:id="90" ${by}><w:rPr/></w:rPrChange></w:rPr></w:pPr><w:ins w:id="1" ${by}>${run('Proposed ')}</w:ins><w:commentRangeStart w:id="0"/><w:ins w:id="2" ${by}>${run('wording')}</w:ins><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p>
    <w:tbl><w:tr>${cell(`<w:p>${run('Kept')}</w:p>`)}</w:tr><w:tr><w:trPr><w:ins w:id="3" ${by}/></w:trPr>${cell(`<w:p><w:pPr><w:rPr><w:ins w:id="4" ${by}/></w:rPr></w:pPr><w:ins w:id="5" ${by}>${run('Added')}</w:ins></w:p>`)}</w:tr><w:tr><w:trPr><w:del w:id="6" ${by}/></w:trPr>${cell(`<w:p><w:pPr><w:rPr><w:del w:id="7" ${by}/></w:rPr></w:pPr><w:del w:id="8" ${by}><w:r><w:delText>Removed</w:delText></w:r></w:del></w:p>`)}</w:tr></w:tbl><w:p/>`,
    { 'comments.xml': `<w:comments xmlns:w="${word}"><w:comment w:id="0" w:author="Reviewer"><w:p>${run('Is this right?')}</w:p></w:comment></w:comments>`,
      'commentsIds.xml': '<ids/>', 'commentsExtensible.xml': '<extensible/>' },
    `<Relationship Id="rId1" Type="${relations}/comments" Target="comments.xml"/>`);
  await reopen(page, buffer, 'word-review', 'docx');
  const changes = await page.evaluate(() => (window as any).fpDocs.reviewChanges.map((entry: any) => [entry.change.kind, entry.ranges[0].scope]));
  expect(changes).toEqual([['insertion', 'text'], ['insertion', 'row'], ['deletion', 'row']]);
  expect(messages.join()).toContain('Tracked formatting of paragraph marks');
  const saved = await save(page, 'docx', 'word-review');
  const source = await (await JSZip.loadAsync(saved)).file('word/document.xml')!.async('text');
  expect(source).toMatch(/<\/w:ins><w:commentRangeStart w:id="0"\/><w:ins /);
  await reopen(page, saved, 'word-review-saved', 'docx');
  await decide(page, false);
  await expect(page.locator('.fp-editor tr')).toHaveText(['Kept', 'Removed']);
});

test('Word numbering, inherited section headers and page fields open as Word shows them', async ({ page }) => {
  await blank(page);
  page.on('dialog', dialog => dialog.accept());
  const item = (value: string, level = 0, style = '') => `<w:p><w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : `<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="1"/></w:numPr>`}</w:pPr>${run(value)}</w:p>`;
  const level = (index: number, format: string) => `<w:lvl w:ilvl="${index}"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="%${index + 1}."/><w:pPr><w:ind w:left="${720 * (index + 1)}" w:hanging="360"/></w:pPr></w:lvl>`;
  const field = (code: string) => `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${code} \\* MERGEFORMAT </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>9</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`;
  const portrait = '<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>';
  const landscape = portrait.replace('w:w="12240" w:h="15840"', 'w:w="15840" w:h="12240" w:orient="landscape"');
  const buffer = await wordFile(item('One') + item('Nested', 1) + item('Two') + `<w:p>${run('Between')}</w:p>` + item('Three') + item('Styled', 0, 'ListNumber')
    + `<w:p><w:pPr><w:sectPr><w:headerReference w:type="even" r:id="rId2"/><w:headerReference w:type="default" r:id="rId2"/>${portrait}</w:sectPr></w:pPr></w:p><w:p>${run('Wide')}</w:p><w:sectPr>${landscape}</w:sectPr>`, {
    'numbering.xml': `<w:numbering xmlns:w="${word}"><w:abstractNum w:abstractNumId="7">${level(0, 'decimal')}${level(1, 'lowerLetter')}</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="7"/></w:num></w:numbering>`,
    'styles.xml': `<w:styles xmlns:w="${word}"><w:style w:type="paragraph" w:styleId="ListNumber"><w:name w:val="List Number"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style></w:styles>`,
    'header1.xml': `<w:hdr xmlns:w="${word}"><w:sdt><w:sdtContent><w:p>${run('Contract')}<w:r><w:tab/></w:r><w:r><w:tab/></w:r>${run('Page ')}${field('PAGE')}${run(' of ')}${field('NUMPAGES')}</w:p></w:sdtContent></w:sdt></w:hdr>`,
  }, `<Relationship Id="rId2" Type="${relations}/header" Target="header1.xml"/>`);
  await reopen(page, buffer, 'word-numbering', 'docx');
  const doc = await docJSON(page);
  expect(doc.attrs.headerFooter.header).toEqual({ left: 'Contract', center: '', right: 'Page {page} of {pages}' });
  const [first, between, second, section] = doc.content;
  expect(first.content.map((node: Json) => node.content[0].content[0].text)).toEqual(['One', 'Two']);
  expect(first.content[0].content[1]).toMatchObject({ type: 'ordered_list', attrs: { listStyle: 'decimal', order: 1 } });
  expect(first.content[0].content[0].attrs).toMatchObject({ indent: 0, firstIndent: 0 });
  expect(between.content[0].text).toBe('Between');
  expect(second.attrs.order).toBe(3);
  expect(second.content.map((node: Json) => node.content[0].content[0].text)).toEqual(['Three', 'Styled']);
  expect(section.attrs.section.orientation).toBe('landscape');
});

for (const [name, body, message] of [
  ['columns', '<w:p/><w:sectPr><w:cols w:num="2"/></w:sectPr>', 'a multi-column Word section'],
  ['borders', `<w:p><w:pPr><w:keepNext/><w:pPrChange w:id="1" ${by}><w:pPr/></w:pPrChange></w:pPr></w:p>`, 'a tracked change to Word paragraph settings the editor cannot show'],
  ['layout', `<w:tbl><w:tblPr><w:tblPrChange w:id="1" ${by}><w:tblPr/></w:tblPrChange></w:tblPr><w:tr><w:tc><w:p/></w:tc></w:tr></w:tbl>`, 'tracked changes to table layout'],
  ['mark', `<w:p><w:pPr><w:rPr><w:ins w:id="1" ${by}/></w:rPr></w:pPr></w:p><w:tbl><w:tr><w:tc><w:p/></w:tc></w:tr></w:tbl>`, 'a tracked paragraph mark beside a table'],
]) {
  test('Word ' + name + ' that cannot be kept stop conversion and leave the open document', async ({ page }) => {
    await blank(page);
    await page.keyboard.insertText('Keep this');
    await page.locator('#fp-import-input').setInputFiles({ name: 'refused.docx', mimeType: 'application/octet-stream', buffer: await wordFile(body) });
    await expect(page.getByText(message)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Download original' })).toBeVisible();
    await expect(page.locator('.fp-editor')).toHaveText('Keep this');
  });
}

const resaved = (name: string) => readFile(join('tests', 'fixtures', 'office', 'fidelity', 'writer', name));
const texts = (doc: Json) => {
  const found: string[] = [];
  const visit = (node: Json) => node.type === 'paragraph' ? void found.push((node.content ?? []).map((part: Json) => part.text ?? '').join('')) : node.content?.forEach(visit);
  visit(doc);
  return found;
};

test('Writer changes that cross paragraphs open as separate, reversible decisions', async ({ page }) => {
  await blank(page);
  const messages: string[] = [];
  page.on('dialog', dialog => { messages.push(dialog.message()); void dialog.accept(); });
  const outcomes = [
    ['accepted', true, ['Opening clause', 'A whole new paragraph', 'Then the terms', 'Keptclosing']],
    ['rejected', false, ['Openingthe terms', 'Kept removed tail', 'A removed paragraph', 'Old start closing']],
  ] as const;
  for (const [name, accept, expected] of outcomes) {
    await reopen(page, await resaved('paragraphs.odt'), name, 'odt');
    await decide(page, accept);
    expect(texts(await docJSON(page))).toEqual(expected);
  }
  expect(messages.join()).toContain('crosses paragraphs opens as separate');
});

for (const kind of kinds) {
  test(kind + ' decisions and structure survive an independent Writer save', async ({ page }) => {
    await blank(page);
    page.on('dialog', dialog => dialog.accept());
    for (const accept of [true, false]) {
      await reopen(page, await resaved('breaks.' + kind), 'breaks-' + accept, kind);
      await decide(page, accept);
      expect(texts(await docJSON(page))).toEqual(accept ? ['Heading', 'split off', 'AlphaBetaGamma', 'One', 'Two', 'ThreeFour', 'End'] :
        ['Headingsplit off', 'Alpha', 'Beta', 'Gamma', 'OneTwo', 'Three', 'Four', 'End']);
    }
    await reopen(page, await resaved('structure.' + kind), 'structure', kind);
    const doc = await docJSON(page);
    expect(doc.attrs.headerFooter.header).toMatchObject({ left: 'Contract' });
    expect(doc.attrs.headerFooter.footer).toMatchObject({ center: 'Page {page} of {pages}' });
    expect(doc.content.slice(0, 8).map((node: Json) => node.attrs.style)).toEqual(['title', 'subtitle', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
    const lists = doc.content.filter((node: Json) => node.type.endsWith('_list'));
    expect(lists.map((node: Json) => [node.type, node.attrs.listStyle, node.attrs.order])).toEqual([['ordered_list', 'decimal', 1], ['ordered_list', 'upper-roman', 2], ['bullet_list', 'arrow', undefined]]);
    expect(lists[0].content[0].content[1].content[0].content[1].type).toBe('bullet_list');
    expect(doc.content.find((node: Json) => node.type === 'page_break').attrs.section).toMatchObject({ size: 'a4', orientation: 'landscape' });
  });
}

test('Word paragraph formatting decisions survive an independent Writer save', async ({ page }) => {
  await blank(page);
  page.on('dialog', dialog => dialog.accept());
  await reopen(page, await resaved('properties.docx'), 'properties', 'docx');
  const [first] = (await docJSON(page)).content;
  expect(first.attrs).toMatchObject({ align: 'center', indent: 18, formatChange: { kind: 'formatting', source: 'Reviewer', before: { style: 'h2', rightIndent: 12 } } });
  await decide(page, false);
  expect((await docJSON(page)).content[0].attrs).toMatchObject({ style: 'h2', align: null, indent: 0, rightIndent: 12, formatChange: null });
});

test('a tracked paragraph style survives an independent Writer save', async ({ page }) => {
  await blank(page);
  page.on('dialog', dialog => dialog.accept());
  for (const accept of [true, false]) {
    await reopen(page, await resaved('styles.docx'), 'styles-' + accept, 'docx');
    expect(await page.evaluate(() => (window as any).fpDocs.reviewChanges.length)).toBe(3);
    await decide(page, accept);
    const [heading] = (await docJSON(page)).content;
    expect(heading.attrs.style).toBe(accept ? 'h1' : 'normal');
    const look = (part: number) => Object.fromEntries((heading.content[part].marks ?? []).map((mark: Json) => [mark.type, Object.values(mark.attrs ?? {})[0] ?? true]));
    expect(look(0)).toEqual(accept ? { fontFamily: 'Calibri Light', fontSize: 16, color: '#2F5496' } : { fontFamily: 'Calibri' });
    expect(look(1)).toEqual({ ...look(0), bold: true });
    expect(heading.content.at(-1).text).toBe(accept ? 'added' : 'removed');
  }
});
