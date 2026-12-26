import type { Node as PMNode } from 'prosemirror-model';
import { TableMap } from 'prosemirror-tables';
import { notSupported } from './common';

type Slot = { cell: PMNode; continuation: boolean };

/** The editor stores each cell once. Office formats also address covered rows. */
export function grid(table: PMNode) {
  const layout = TableMap.get(table);
  if (layout.problems?.length || layout.width > 100 || layout.width * layout.height > 100_000)
    return notSupported('an invalid or oversized Office table');
  const rows: Slot[][] = [];
  for (let r=0; r<layout.height; r++) {
    const row: Slot[] = [];
    for (let c=0; c<layout.width;) {
      const index = r * layout.width + c;
      const offset = layout.map[index];
      const cell = table.nodeAt(offset);
      if (!cell || cell.attrs.colspan < 1) return notSupported('an invalid table span');
      row.push({cell, continuation: r > 0 && layout.map[index-layout.width] === offset});
      c += cell.attrs.colspan;
    }
    rows.push(row);
  }
  return {width:layout.width,rows};
}
