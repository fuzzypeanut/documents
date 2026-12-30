import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EditorState } from 'prosemirror-state';
import { history, undo, redo } from 'prosemirror-history';
import { Fragment, Slice, type Node as PMNode } from 'prosemirror-model';
import { normalizeUrl } from '../../src/engine/commands';
import { schema } from '../../src/model/schema';
import { plainColor } from '../../src/model/input';
import { pictureShare } from '../../src/model/raster';
import { inSmallSteps, MAX_PICTURE, refusal, storedSlice, valueStored } from '../../src/model/stored';

const p = (...content: PMNode[]) => schema.node('paragraph', null, content);
const linked = (href: string, title: string | null = null) => schema.text('text', [schema.mark('link', { href, title })]);
const nested = (levels: number): PMNode => levels ? schema.node('bullet_list', null, [schema.node('list_item', null, [p(schema.text('x')), nested(levels - 1)])]) : p();
const refused = (before: PMNode, change: (state: EditorState) => EditorState['tr']) => {
  const state = EditorState.create({ doc: before });
  const tr = change(state);
  return refusal(before, tr.doc, tr.steps);
};

describe('what the service stores', () => {
  it('has the same answer as the service for every shared example', () => {
    const examples = JSON.parse(readFileSync(join(process.cwd(), 'backend/stored-values.json'), 'utf8'));
    const differ = examples.filter(({ kind, key, value, repeat, stored }: any) => valueStored(kind, key, repeat ? value + 'é'.repeat(repeat) : value) !== stored);
    expect(differ).toEqual([]);
  });

  it('reads a picture of the largest size', () => {
    const source = 'data:image/png;base64,' + btoa('\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\x10\0\0\0\x0c\0').padEnd(MAX_PICTURE, 'A');
    expect([valueStored('image', 'src', source), valueStored('image', 'src', source + '!'), valueStored('image', 'src', source.padEnd(MAX_PICTURE + 26, 'A'))]).toEqual([true, false, false]);
  });

  it('changes foreign content to what is stored', () => {
    const cell = schema.node('table_cell', { colspan: 200, rowspan: 0, colwidth: Array(200).fill(9) }, [p(linked('../a'), linked('HTTPS://a.test/B', 'é'.repeat(2000)))]);
    const table = schema.node('table', null, [schema.node('table_row', null, [cell])]);
    const list = schema.node('ordered_list', { order: 200_000, listStyle: 'a b' }, [schema.node('list_item', null, [p(schema.text('a\0b', [schema.mark('comment', { id: 'c1' })]))])]);
    const { content } = storedSlice(new Slice(Fragment.from([table, list]), 0, 0), 1);
    const before = schema.node('doc', null, [p()]);
    expect(refused(before, state => state.tr.replaceWith(0, 2, content))).toBeNull();
    expect(content.child(0).textContent + content.child(1).textContent).toBe('texttextab');
    const [plain, link] = content.child(0).firstChild!.firstChild!.firstChild!.content.content;
    expect(plain.marks).toEqual([]);
    expect(link.marks[0].attrs.href).toBe('https://a.test/B');
    expect(link.marks[0].attrs.title).toBe('é'.repeat(1024));
  });

  it('pastes content that is nested too deeply as paragraphs', () => {
    const slice = (levels: number) => storedSlice(new Slice(Fragment.from(nested(levels)), 0, 0), 1).content;
    expect(slice(20).firstChild!.type.name).toBe('bullet_list');
    expect(slice(30).firstChild!.type.name).toBe('paragraph');
    expect(slice(30).textBetween(0, slice(30).size)).toBe('x'.repeat(30));
  });

  it('names an edit that the service would refuse, and no other', () => {
    const doc = schema.node('doc', null, [p(schema.text('one')), p(schema.text('two')), nested(23)]);
    expect(refused(doc, state => state.tr.insertText('more', 2))).toBeNull();
    expect(refused(doc, state => state.tr.delete(1, 3))).toBeNull();
    expect(refused(doc, state => state.tr.addMark(1, 3, schema.mark('link', { href: 'ftp://a.test' })))).toBe('content');
    expect(refused(doc, state => state.tr.insert(1, linked('/a')))).toBe('content');
    expect(refused(doc, state => state.tr.insertText('a\0b', 1))).toBe('content');
    expect(refused(doc, state => state.tr.setNodeAttribute(0, 'indent', 5000))).toBe('content');
    expect(refused(doc, state => state.tr.setDocAttribute('headerFooter', { header: { left: 'é'.repeat(501) } }))).toBe('content');
    expect(refused(doc, state => state.tr.insert(1, schema.text('x'.repeat(3_900_000))))).toBe('size');
    expect(refused(schema.node('doc', null, [p()]), state => state.tr.insert(0, nested(24)))).toBe('content');
  });

  it('takes several large pictures in steps that each fit in a request, also with undo and redo', () => {
    // The size counts here, not the picture.
    const picture = (id: string) => schema.node('image', { src: 'data:image/png;base64,' + id.repeat(3_000_000) });
    const row = schema.node('table_row', null, [schema.node('table_cell', null, [p(picture('B'), schema.text(' and '), picture('C'))])]);
    const doc = schema.node('doc', null, [p(schema.text('one'), picture('A')), schema.node('table', null, [row]), p(schema.text('end'))]);
    let state = EditorState.create({ doc, plugins: [history()] });
    const dispatch = (tr: EditorState['tr']) => {
      const fitted = inSmallSteps(state, tr);
      expect(fitted.doc.eq(tr.doc)).toBe(true);
      expect(Math.max(...fitted.steps.map(step => JSON.stringify(step.toJSON()).length))).toBeLessThan(3_900_000);
      state = state.apply(fitted);
    };
    dispatch(state.tr.delete(2, doc.content.size - 2));
    const deleted = state.doc;
    undo(state, dispatch);
    expect(state.doc.eq(doc)).toBe(true);
    redo(state, dispatch);
    expect(state.doc.eq(deleted)).toBe(true);
    undo(state, dispatch);
    expect(state.doc.eq(doc)).toBe(true);
    expect(undo(state)).toBe(false);
  });

  it('divides the room of a request among the pictures, and small ones stay as they are', () => {
    expect(pictureShare([3000], 4000)).toBe(0);
    expect(pictureShare([3000, 3000], 4000)).toBe(2000);
    expect(pictureShare([100, 3000, 200, 3000], 4300)).toBe(2000);
    expect(pictureShare(Array(10).fill(2000), 4000)).toBe(400);
    expect(pictureShare([], -5)).toBe(0);
  });

  it('writes the colors of styles as the exports need them', () => {
    expect(['#D93025', 'rgb(217, 48, 37)', 'rgba(0, 0, 0, 0.5)', 'rgba(0, 0, 0, 0)', 'inherit', 'var(--a)', '', null].map(plainColor))
      .toEqual(['#d93025', '#d93025', '#808080', null, null, null, null, null]);
  });

  it('finds a refused value between equal neighbors', () => {
    const picture = schema.node('image', { src: 'data:image/png;base64,AAAA' });
    const doc = schema.node('doc', null, [p(picture, picture)]);
    expect(refused(doc, state => state.tr.insert(2, picture))).toBe('content');
  });
});

describe('addresses in the link dialog', () => {
  it.each([
    ['HTTPS://Example.org/A', 'https://Example.org/A'], ['MailTo:a@b.co', 'mailto:a@b.co'], ['tel:5551234', 'tel:5551234'], ['#part', '#part'],
    ['localhost:8080/a', 'https://localhost:8080/a'], ['example.com:8080', 'https://example.com:8080'],
    ['ftp://example.org/a', null], ['file:///C:/a', null], ['/guide', null], ['//example.org', null], ['slack://x', null], ['example.org/' + 'a'.repeat(2048), null],
  ])('%.40s', (typed, stored) => expect(normalizeUrl(typed)).toBe(stored));
});
