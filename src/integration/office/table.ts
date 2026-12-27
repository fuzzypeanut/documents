import type { Node as PMNode } from 'prosemirror-model';
import { TableMap } from 'prosemirror-tables';
import { notSupported } from './common';

type Slot = { cell: PMNode; continuation: boolean };

/** The editor stores each cell once. Office formats also address covered rows. */
export function grid(table: PMNode) {
  // Measure the grid first. The table map allocates every slot of it.
  const covered = new Map<number, number>();
  let width = 0;
  table.forEach((row, _, index) => {
    let used = covered.get(index) ?? 0;
    covered.delete(index);
    row.forEach(cell => {
      used += cell.attrs.colspan;
      for (let next = 1; next < cell.attrs.rowspan; next++) covered.set(index + next, (covered.get(index + next) ?? 0) + cell.attrs.colspan);
    });
    width = Math.max(width, used);
  });
  if (width > 100 || width * table.childCount > 100_000) return notSupported('an invalid or oversized Office table');
  const layout = TableMap.get(table);
  if (layout.problems?.length || layout.width > 100 || layout.width * layout.height > 100_000)
    return notSupported('an invalid or oversized Office table');
  const cells = new Map<number, PMNode>();
  table.forEach((row, start) => row.forEach((cell, offset) => cells.set(start + 1 + offset, cell)));
  const rows: Slot[][] = [];
  for (let r=0; r<layout.height; r++) {
    const row: Slot[] = [];
    for (let c=0; c<layout.width;) {
      const index = r * layout.width + c;
      const offset = layout.map[index];
      const cell = cells.get(offset);
      if (!cell || cell.attrs.colspan < 1) return notSupported('an invalid table span');
      row.push({cell, continuation: r > 0 && layout.map[index-layout.width] === offset});
      c += cell.attrs.colspan;
    }
    rows.push(row);
  }
  return {width:layout.width,rows};
}
