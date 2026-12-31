/** The document that the member has just made with "New document". Only in memory, so a reload or a link does not count. */
let started = '';
export const startedByMember = (id: string) => { started = id; };

/** Whether the editor opens for that document. Opening it again later does not count. */
export function takeStarted(id: string) {
  const own = started === id;
  started = '';
  return own;
}
