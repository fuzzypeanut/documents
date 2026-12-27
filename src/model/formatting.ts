import { Node as PMNode } from 'prosemirror-model';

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
  const { list: _list, ...properties } = before;
  return { ...node.attrs, ...properties, formatChange: null };
}

/** True if a pending paragraph break at `index` still has a paragraph to join. List items join their successor. */
export function breakHasTarget(parent: PMNode, index: number, list?: PMNode | null, itemIndex = 0) {
  if (index + 1 < parent.childCount) return parent.child(index + 1).type.name === 'paragraph';
  return parent.type.name === 'list_item' && !!list && itemIndex + 1 < list.childCount;
}
