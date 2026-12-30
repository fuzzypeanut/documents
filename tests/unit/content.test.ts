import { describe, expect, it } from 'vitest';
import type { Content } from '../../../sdk-typescript/src/content';
import { CONTENT_NODE, contentName, fixedCopy, insertedContent, tableText, type InsertedContent } from '../../src/model/content';
import { docFromJSON, docToJSON, formatVersionOf } from '../../src/model/document';
import { plainText } from '../../src/model/stats';
import { withoutContent } from '../../src/model/plainContent';
import { nativeFormat } from '../../src/integration/local/formats';
import { S, doc, p } from './helpers';

const number = (value: number) => String.fromCharCode(value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255);
const chunk = (name: string, data = '') => number(data.length) + name + data + 'crc!';
export const png = (width: number, height: number) =>
  btoa('\x89PNG\r\n\x1a\n' + chunk('IHDR', number(width) + number(height) + '\x08\x06\0\0\0') + chunk('IDAT', 'data') + chunk('IEND'));

const about = { name: 'Costs, A1:B2', alt: 'Costs by month', takenAt: '2026-12-30T10:00:00.000Z', outdated: false };
const table: Content = { kind: 'table', ...about, table: { columns: 2, rows: [
  [{ text: 'Item', header: 'column' }, { text: 'Price', header: 'column', align: 'right' }],
  [{ text: 'Tea\nGreen', bold: true }, { text: '5', align: 'right' }],
] } };
const picture: Content = { kind: 'picture', ...about, picture: { png: png(400, 200), width: 400, height: 200, scale: 2 } };
const place = { interface: 'fp.content.provider', major: 1, provider: 'org.example.sheets', source: 'Sheets', reference: 'a-1', alt: 'Costs by month', width: null } as const;
const fixed = (content: Content, changes = {}): InsertedContent => ({ ...place, ...fixedCopy(content), ...changes });
const live: InsertedContent = { ...place, live: true, name: null, takenAt: null, outdated: false, table: null, picture: null };
const element = (attrs: InsertedContent) => S.node(CONTENT_NODE, { ...attrs });

describe('content of another application', () => {
  it('is stored as one closed element with one copy, or as a live one with none', () => {
    const stored = docToJSON(doc(p('a'), element(fixed(table)), element(fixed(picture)), element(live)));
    expect(docFromJSON(JSON.parse(JSON.stringify(stored))).childCount).toBe(4);
    expect(JSON.stringify(stored.content![3])).not.toContain('Costs, A1');
    for (const wrong of [fixed(table, { live: true }), { ...live, name: 'Costs' }, { ...live, live: false }, fixed(table, { picture: (picture as { picture: unknown }).picture }),
      fixed(table, { provider: '../x' }), fixed(table, { reference: 'a/b' }), fixed(table, { alt: '' }), fixed(table, { width: 5 }), fixed(table, { takenAt: '2026' }),
      fixed(table, { html: '<b>' }), fixed(table, { major: 2 }), fixed(picture, { picture: { png: 'AAAA', width: 1, height: 1, scale: 1 } })])
      expect(() => docFromJSON({ type: 'doc', content: [{ type: CONTENT_NODE, attrs: wrong }] }), JSON.stringify(wrong)).toThrow();
    expect(() => docFromJSON({ type: 'doc', content: [{ type: CONTENT_NODE }] })).toThrow();
    const many = (count: number) => ({ type: 'doc', content: Array.from({ length: count }, () => ({ type: CONTENT_NODE, attrs: live })) });
    expect(docFromJSON(many(60)).childCount).toBe(60);
    expect(() => docFromJSON(many(61))).toThrow();
  });

  it('has a name and a text form', () => {
    expect(contentName(fixed(table), fixed(table))).toBe('Table from Sheets: Costs, A1:B2');
    expect(contentName(live, { table: null, picture: null, name: null })).toBe('Live content from Sheets: Costs by month');
    expect(tableText(fixed(table).table!)).toBe('Item\tPrice\nTea Green\t5');
    expect(plainText(doc(p('a'), element(fixed(table)), element(live)))).toBe('a\nItem\tPrice\nTea Green\t5\nCosts by month');
    expect(insertedContent({ ...place, live: true })).toEqual(live);
  });

  it('becomes an ordinary table or picture in a file, without the way to its source', () => {
    const list = S.node('bullet_list', null, [S.node('list_item', null, [p('b'), element(fixed(table))])]);
    const read = (shown: InsertedContent) => (shown.reference === 'a-1' ? table : 'Live content from Sheets. You do not have access.');
    const plain = withoutContent(doc(element(fixed(picture)), list, element(live), element({ ...live, reference: 'b' })), 150, read);
    plain.check();
    expect(JSON.stringify(plain.toJSON())).not.toMatch(/inserted_content|org\.example|a-1|fp\.content/);
    expect(plain.child(0).firstChild!.attrs).toMatchObject({ width: 150, height: 75, alt: 'Costs by month' });
    const shown = plain.child(1).firstChild!.child(1);
    expect(shown.type.name).toBe('table');
    expect(shown.firstChild!.firstChild!.type.name).toBe('table_header');
    expect(shown.child(1).firstChild!.childCount).toBe(2);
    expect(shown.child(1).child(1).firstChild!.attrs.align).toBe('right');
    expect(plain.child(2).type.name).toBe('table');
    expect(plain.child(3).textContent).toBe('Live content from Sheets. You do not have access.');
    const without = doc(p('a'));
    expect(withoutContent(without, 150, read)).toBe(without);
  });

  it('raises the version of the file, and only of a file that has it', async () => {
    expect([formatVersionOf(doc(p('a'))), formatVersionOf(doc(p('a'), element(live)))]).toEqual([1, 2]);
    const file = await nativeFormat.export!({ title: 'T', doc: doc(p('a'), element(fixed(table))), comments: [] });
    expect(JSON.parse(await file.text()).formatVersion).toBe(2);
    expect((await nativeFormat.import!(file, 't.fpdoc')).content.content).toHaveLength(2);
    const newer = new Blob([(await file.text()).replace(/("formatVersion": ?)2/, (_, key) => key + '3')]);
    await expect(nativeFormat.import!(newer, 't.fpdoc')).rejects.toThrow();
  });
});
