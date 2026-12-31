import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import type { Node } from 'prosemirror-model';
import { docxFormat } from '../../src/integration/office/docx';
import { odtFormat } from '../../src/integration/office/odt';
import { docFromJSON } from '../../src/model/document';

const formats = { docx: docxFormat, odt: odtFormat };
type Kind = keyof typeof formats;
const KINDS: Kind[] = ['docx', 'odt'];

async function open(kind: Kind, data: Uint8Array) {
  const bytes = new Uint8Array(data).buffer;
  const result = await formats[kind].import!({ size: bytes.byteLength, arrayBuffer: async () => bytes } as unknown as File, 'colors.' + kind);
  return docFromJSON(result.content);
}
/** Each text with its own color and highlight. */
function colors(doc: Node) {
  const found: Record<string, string> = {};
  doc.descendants(node => {
    const color = (name: string) => node.marks.find(mark => mark.type.name === name)?.attrs.color.toLowerCase() ?? '-';
    if (node.isText) found[node.text!] = color('color') + ' ' + color('highlight');
  });
  return found;
}

describe('text colors of office files', () => {
  /** Written by LibreOffice Writer 26.8, which shows all of the texts except cell3 clearly. */
  it.each(KINDS)('keeps text readable that Writer shows on a dark background (%s)', async kind => {
    expect(colors(await open(kind, await readFile('tests/fixtures/office/writer-colors.' + kind)))).toEqual({
      'dark band': '#ffffff #1f1f1f',
      'auto in white style': '- -',
      'white on dark paragraph': '#ffffff #1f4e79',
      cell0: '#ffffff -',
      cell1: '#ffcc00 -',
      cell2: '- -',
      // Black was chosen for this text.
      cell3: '#000000 -',
    });
  });

  it.each(KINDS)('keeps the colors through its own files (%s)', async kind => {
    const doc = await open(kind, await readFile('tests/fixtures/office/writer-colors.' + kind));
    for (const next of KINDS) {
      const file = await formats[next].export!({ title: 'colors', doc, comments: [] } as never);
      expect(colors(await open(next, new Uint8Array(await file.arrayBuffer())))).toEqual(colors(doc));
    }
  });
});
