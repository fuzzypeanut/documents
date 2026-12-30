/** Turns content of other applications into ordinary tables and pictures, for files that do not know the element. */
import { Fragment, type Node as PMNode } from 'prosemirror-model';
import type { Content, ContentTable } from '../../../sdk-typescript/src/content';
import { CONTENT_NODE, countContents, MAX_CONTENTS, pictureSource, pictureWidth, type InsertedContent } from './content';
import { docFromJSON, docToJSON, type DocContentJSON } from './document';
import { pageGeometry, type PageSetup } from './page';
import { schema } from './schema';

function paragraphs(text: string, align: string | undefined, marks: string[]): PMNode[] {
  return text.split('\n').map((line) => schema.node('paragraph', { align: align ?? null }, line ? schema.text(line, marks.map((name) => schema.mark(name))) : undefined));
}

function tableNode(table: ContentTable): PMNode {
  return schema.node('table', null, table.rows.map((row) => schema.node('table_row', null, row.map(({ text, header, align, bold, italic, colspan = 1, rowspan = 1 }) =>
    schema.node(header ? 'table_header' : 'table_cell', { colspan, rowspan }, paragraphs(text, align, [...(bold ? ['bold'] : []), ...(italic ? ['italic'] : [])]))))));
}

/** `read` gives the content of a live element that this member sees now, or the text that stands in its place. The first `keep` elements stay. */
export function withoutContent(doc: PMNode, maxWidth: number, read: (element: InsertedContent) => Content | string, keep = 0): PMNode {
  const plain = (node: PMNode): PMNode => {
    if (node.type.name !== CONTENT_NODE || keep-- > 0) return node;
    const element = node.attrs as InsertedContent;
    const shown = element.live ? read(element) : element;
    if (typeof shown === 'string') return schema.node('paragraph', null, schema.text(shown));
    if ('table' in shown && shown.table) return tableNode(shown.table);
    const { picture } = shown as { picture: NonNullable<InsertedContent['picture']> };
    const width = Math.min(maxWidth, pictureWidth(picture, element.width));
    return schema.node('paragraph', null, schema.node('image', { src: pictureSource(picture), alt: element.alt, width: Math.round(width),
      height: Math.max(1, Math.round((width * picture.height) / picture.width)) }));
  };
  const visit = (node: PMNode): PMNode => {
    if (node.isLeaf) return plain(node);
    if (node.isTextblock) return node;
    const children: PMNode[] = [];
    let changed = false;
    node.forEach((child) => {
      const next = visit(child);
      changed ||= next !== child;
      children.push(next);
    });
    return changed ? node.copy(Fragment.from(children)) : node;
  };
  return visit(doc);
}

export const TOO_MANY_CONTENTS = `A document can have at most ${MAX_CONTENTS} tables and pictures from other applications. The others become ordinary tables and pictures. Live content among them becomes its description.`;

/** A recovery draft can have more elements than a document may. Those over the limit become ordinary content. */
export function withinLimit(content: unknown): { content: DocContentJSON; many: boolean } {
  const doc = docFromJSON(content, Infinity);
  const many = countContents(doc) > MAX_CONTENTS;
  return { many, content: docToJSON(many ? withoutContent(doc, pageGeometry(doc.attrs.page as PageSetup).contentWidth, (element) => element.alt, MAX_CONTENTS) : doc) };
}
