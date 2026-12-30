import type { Node as PMNode } from 'prosemirror-model';
import type { ListMembership } from '../../model/formatting';
import { schema } from '../../model/schema';
import { attribute, child, children, escape, notSupported } from './common';

/** Text in a list starts one step further in at each level. */
export const LIST_STEP = 36;
const LEVELS = 9;
const FORMATS: Record<string, string> = { decimal: 'decimal', upperLetter: 'upper-alpha', lowerLetter: 'lower-alpha', upperRoman: 'upper-roman', lowerRoman: 'lower-roman' };
const NUMBERS = Object.fromEntries(Object.entries(FORMATS).map(([word, editor]) => [editor, word]));
const BULLETS: Record<string, string> = { disc: '•', arrow: '➢', dash: '–', star: '★' };
/** The editor varies its default markers by depth, as Word does. */
const DEFAULT_NUMBERS = ['decimal', 'lower-alpha', 'lower-roman', 'decimal'];
const DEFAULT_BULLETS = ['•', '◦', '▪', '•'];
const at = <T>(values: T[], level: number) => values[Math.min(level, values.length - 1)];

/** The numbering the editor displays for a list at this depth. */
export const displayedNumber = (listStyle: string, level: number) => {
  if (!(listStyle in NUMBERS)) return notSupported('custom list markers');
  return listStyle === 'decimal' ? at(DEFAULT_NUMBERS, level) : listStyle;
};
export const displayedBullet = (listStyle: string, level: number) => listStyle === 'disc' ? at(DEFAULT_BULLETS, level) :
  BULLETS[listStyle] ?? notSupported('checklists or custom list markers');
export const numberStyle = (shown: string, level: number) => shown === at(DEFAULT_NUMBERS, level) ? 'decimal' : shown;
export const bulletStyle = (glyph: string) => Object.entries(BULLETS).find(([, value]) => value === glyph)?.[0] ??
  ({ '\uf0d8': 'arrow', '-': 'dash', '—': 'dash' } as Record<string, string>)[glyph] ?? 'disc';
export const knownBullet = (glyph: string) => /^[•◦▪●○■o➢–★—-]$|^[\uf0b7\uf0a7\uf0d8\uf06f]$/.test(glyph);

export type WordList = ListMembership & { key: string; level: number; indent?: number };

/** Resolve paragraph numbering and continue each Word counter in document order. */
export function wordNumbering(numbering: Element | null, warnings: Set<string>) {
  const counters = new Map<string, number>();
  const started = new Set<string>();
  const byId = (tag: string, key: string) => {
    const found = new Map<string, Element>();
    for (const node of children(numbering, tag)) if (!found.has(attribute(node, key) ?? '')) found.set(attribute(node, key) ?? '', node);
    return found;
  };
  const instances = byId('num', 'numId');
  const abstracts = byId('abstractNum', 'abstractNumId');
  const val = (node: Element | null, name: string) => attribute(child(node, name), 'val');
  /**
   * `count` is false for the previous state of a tracked change, which must not advance the numbers.
   * `heading` says whether a heading has its numbering from its style or from the paragraph.
   */
  return (id: string, levelText: string | undefined, count: boolean, heading?: 'style' | 'paragraph'): WordList | null => {
    const level = Number(levelText ?? 0);
    const instance = instances.get(id) ?? null;
    const abstractId = val(instance, 'abstractNumId');
    const abstract = abstracts.get(abstractId ?? '') ?? null;
    if (!Number.isInteger(level) || level < 0 || level >= LEVELS || !abstract) return notSupported('missing or invalid Word list numbering');
    const override = children(instance, 'lvlOverride').find(n => attribute(n, 'ilvl') === String(level)) ?? null;
    const definition = child(override, 'lvl') ?? children(abstract, 'lvl').find(n => attribute(n, 'ilvl') === String(level)) ?? null;
    const format = val(definition, 'numFmt') ?? 'decimal';
    const marker = val(definition, 'lvlText') ?? '';
    const indentation = child(child(definition, 'pPr'), 'ind');
    const left = Number(attribute(indentation, 'left') ?? attribute(indentation, 'start') ?? NaN) / 20;
    const place = { level, key: id, ...(Number.isFinite(left) && { indent: left }) };
    // Writer gives every heading such a numbering, which shows nothing.
    if (format === 'none') {
      if (marker.trim()) warnings.add('Text that Word puts before a paragraph instead of a number is not kept.');
      return null;
    }
    // A numbered heading is no list item. The text between headings would end the list at each of them.
    const chapter = heading === 'style' || (heading && !!child(definition, 'pStyle'));
    if (chapter) warnings.add('The numbers of headings are not kept.');
    if (chapter && !FORMATS[format]) return null;
    if (format === 'bullet') {
      if (!knownBullet(marker)) warnings.add('Some Word bullet symbols are replaced with the editor bullets.');
      return { ...place, type: 'bullet_list', listStyle: bulletStyle(marker), order: 1 };
    }
    if (!FORMATS[format]) return notSupported('custom Word list numbering');
    if (!chapter && marker !== `%${level + 1}.`) warnings.add('Word list numbers keep their order. Their punctuation may differ.');
    const shown = FORMATS[format];
    if (!chapter && shown === 'decimal' && at(DEFAULT_NUMBERS, level) !== 'decimal') warnings.add('Nested Word numbers use the editor numbering for that level.');
    const counter = abstractId + ':' + level;
    const restart = val(override, 'startOverride') ?? (child(override, 'lvl') ? val(definition, 'start') : undefined);
    let order = counters.get(counter) ?? Number(val(definition, 'start') ?? 1);
    if (restart !== undefined && !started.has(id + ':' + level)) order = Number(restart);
    if (!Number.isInteger(order) || order < 0 || order > 100_000) return notSupported('an invalid Word list number');
    if (count) {
      started.add(id + ':' + level);
      counters.set(counter, order + 1);
      for (let deeper = level + 1; deeper < LEVELS; deeper++) counters.delete(abstractId + ':' + deeper);
    }
    return chapter ? null : { ...place, type: 'ordered_list', listStyle: numberStyle(shown, level), order };
  };
}

/** Build nested editor lists from a run of numbered paragraphs. */
export function listBuilder() {
  type Frame = { key: string; list: WordList; items: PMNode[][] };
  const stack: Frame[] = [];
  const close = () => {
    const { list, items } = stack.pop()!;
    const node = schema.node(list.type, { listStyle: list.listStyle, ...(list.type === 'ordered_list' && { order: list.order }) },
      items.map(content => schema.node('list_item', null, content)));
    if (!stack.length) return node;
    stack.at(-1)!.items.at(-1)!.push(node);
    return null;
  };
  const flush = () => {
    let root: PMNode | null = null;
    while (stack.length) root = close();
    return root ? [root] : [];
  };
  return {
    flush,
    add(list: WordList, content: PMNode[]): PMNode[] {
      const done: PMNode[] = [];
      const end = () => { const root = close(); if (root) done.push(root); };
      while (stack.length && stack.at(-1)!.list.level > list.level) end();
      const current = stack.at(-1);
      if (current?.list.level === list.level && (current.key !== list.key || current.list.type !== list.type)) end();
      // Word can start a list at a deeper level, for example after a paragraph. It keeps its place and its markers.
      const skipped = list.level - (stack.at(-1)?.list.level === list.level ? stack.length - 1 : stack.length);
      if (stack.at(-1)?.list.level !== list.level) stack.push({ key: list.key, items: [], list: skipped && list.type === 'ordered_list' ?
        { ...list, listStyle: numberStyle(displayedNumber(list.listStyle, list.level), list.level - skipped) } : list });
      stack.at(-1)!.items.push(skipped ? content.map(node => 'indent' in node.attrs ? node.type.create({ ...node.attrs, indent: node.attrs.indent + skipped * LIST_STEP }, node.content) : node) : content);
      return done;
    },
  };
}

/** One Word numbering definition for a list at this level. */
export function wordList(id: number, list: ListMembership, level: number) {
  const bullet = list.type === 'bullet_list';
  const format = bullet ? 'bullet' : NUMBERS[displayedNumber(list.listStyle, level)];
  const marker = bullet ? displayedBullet(list.listStyle, level) : `%${level + 1}.`;
  const levels = Array.from({ length: level + 1 }, (_, index) => `<w:lvl w:ilvl="${index}"><w:start w:val="${list.order ?? 1}"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${escape(index === level ? marker : bullet ? marker : `%${index + 1}.`)}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${(index + 1) * LIST_STEP * 20}" w:hanging="360"/></w:pPr></w:lvl>`);
  return `<w:abstractNum w:abstractNumId="${id}"><w:multiLevelType w:val="${level ? 'multilevel' : 'singleLevel'}"/>${levels.join('')}</w:abstractNum>`;
}
