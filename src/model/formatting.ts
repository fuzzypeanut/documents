import type { Node as PMNode } from 'prosemirror-model';
import { DEFAULT_FONT, styleDef } from './styles';

/** Paragraph properties that one tracked formatting change covers. */
export const PARAGRAPH_PROPERTIES = ['style', 'align', 'indent', 'firstIndent', 'rightIndent', 'lineHeight', 'spaceBefore', 'spaceAfter'] as const;

export type ListMembership = { type: 'bullet_list' | 'ordered_list'; listStyle: string; order: number };

/** The properties a pending `formatChange` restores when it is rejected, by node type. */
export function trackedProperties(node: PMNode): Record<string, unknown> | null {
  switch (node.type.name) {
    case 'paragraph': return Object.fromEntries(PARAGRAPH_PROPERTIES.map(key => [key, node.attrs[key]]));
    case 'table_cell': case 'table_header': return { background: node.attrs.background };
    case 'page_break': return node.attrs.section && { page: node.attrs.section };
    case 'doc': return { page: node.attrs.page };
    default: return null;
  }
}

/** Attributes that restore the properties of a rejected change. List membership is restored separately. */
export function restoredAttributes(node: PMNode, before: Record<string, unknown>) {
  if (node.type.name === 'page_break') return { ...node.attrs, section: before.page, formatChange: null };
  const { list: _list, text: _text, ...properties } = before;
  return { ...node.attrs, ...properties, formatChange: null };
}

/** True if a pending paragraph break at `index` still has a paragraph to join. List items join their successor. */
export function breakHasTarget(parent: PMNode, index: number, list?: PMNode | null, itemIndex = 0) {
  if (index + 1 < parent.childCount) return parent.child(index + 1).type.name === 'paragraph';
  return parent.type.name === 'list_item' && !!list && itemIndex + 1 < list.childCount;
}

type TextFormat = { type: string; attrs?: Record<string, any> | null };
/** The text formatting that the previous and the proposed paragraph style supply beyond the editor's own styles. */
export type StyleText = { before: TextFormat[]; after: TextFormat[] };
type Look = Record<string, string | number | true | null>;
const VALUES: Record<string, string> = { fontFamily: 'family', fontSize: 'size', color: 'color', highlight: 'color' };

/** Everything that decides how text looks in this paragraph style. */
function lookOf(formats: readonly TextFormat[], style: string): Look {
  const def = styleDef(style);
  const look: Look = { bold: null, italic: def.italic || null, underline: null, strike: null, superscript: null, subscript: null,
    fontFamily: DEFAULT_FONT, fontSize: def.fontSize, color: def.color ?? '#000000', highlight: null };
  for (const { type, attrs } of formats) if (type in look) look[type] = VALUES[type] ? attrs![VALUES[type]] : true;
  return look;
}
const sameValue = (a: Look[string], b: Look[string]) => a === b || (typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase());
const formatOf = (type: string, value: Look[string]): TextFormat => VALUES[type] ? { type, attrs: { [VALUES[type]]: value } } : { type };

/** Text formatting after its paragraph style is rejected. Formatting the text sets for itself stays. */
export function restoredText(formats: readonly TextFormat[], text: StyleText, style: string, previous: string): TextFormat[] {
  const now = lookOf(formats, style), from = lookOf(text.after, style), to = lookOf(text.before, previous), base = lookOf([], previous);
  return Object.keys(now).flatMap(type => {
    const value = sameValue(now[type], from[type]) ? to[type] : now[type];
    return value === null || sameValue(value, base[type]) ? [] : [formatOf(type, value)];
  });
}

/** What text sets for itself on top of its paragraph style. `off` lists what it turns off. */
export function ownFormatting(formats: readonly TextFormat[], supplied: readonly TextFormat[], style: string) {
  const now = lookOf(formats, style), from = lookOf(supplied, style);
  const own = Object.keys(now).filter(type => !sameValue(now[type], from[type]));
  return { set: own.filter(type => now[type] !== null).map(type => formatOf(type, now[type])), off: own.filter(type => now[type] === null) };
}

/** True if the text sets one of these for itself, to what its new style also gives and its old style does not. */
export function repeatsStyle(own: readonly string[], formats: readonly TextFormat[], text: StyleText, style: string, previous: string) {
  const now = lookOf(formats, style), from = lookOf(text.after, style), to = lookOf(text.before, previous);
  return own.some(type => type in now && sameValue(now[type], from[type]) && !sameValue(from[type], to[type]));
}
