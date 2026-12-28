import type JSZip from 'jszip';
import { MAX_IMPORT_BYTES } from '../../model/input';

const MAX_PART_ELEMENTS = 100_000;
const MAX_ELEMENTS = 300_000;
const MAX_TIME = 30_000;
/** Work this long without a break would make the page stop responding. */
const SLICE = 40;

const tooLarge = () => new Error('The converted document exceeds the import limit.');

/** Timers slow down in background tabs, so a message gives the browser its turn instead. */
const turn = () => new Promise<void>(resolve => {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => { port1.close(); resolve(); };
  port2.postMessage(null);
});

/** What one import may still use. Each limit is charged before the work it covers. */
export class ImportBudget {
  private readonly started = performance.now();
  private resumed = this.started;
  private elements = 0;
  private output = 0;

  check() {
    if (performance.now() - this.started > MAX_TIME) throw new Error('This Office file takes too long to convert.');
  }
  /** Stop when time is up, and let the browser respond between slices of work. */
  async pause() {
    this.check();
    if (performance.now() - this.resumed < SLICE) return;
    await turn();
    this.resumed = performance.now();
  }
  /** Count the elements in the source text, before the parser builds a tree from it. */
  parse(source: string) {
    let found = 0;
    for (let at = source.indexOf('<'); at >= 0; at = source.indexOf('<', at + 1))
      if (source.charCodeAt(at + 1) !== 47 && ++found > MAX_PART_ELEMENTS) break;
    this.elements += found;
    if (found > MAX_PART_ELEMENTS || this.elements > MAX_ELEMENTS) throw new Error('Office XML exceeds structural limits.');
  }
  /** Charge UTF-8 bytes that the converted document will hold. */
  produce(size: number) {
    this.output += size;
    if (this.output > MAX_IMPORT_BYTES) throw tooLarge();
  }
}

const budgets = new WeakMap<JSZip, ImportBudget>();
/** Each opened package has its own budget. */
export function budgetOf(zip: JSZip) {
  let budget = budgets.get(zip);
  if (!budget) budgets.set(zip, budget = new ImportBudget());
  return budget;
}

/** The service counts the whole document, with its structure, and refuses what is larger. Keep room for the change identities. */
export function checkUpload(content: unknown, comments: unknown) {
  if (byteLength(JSON.stringify(content)) + byteLength(JSON.stringify(comments)) > MAX_IMPORT_BYTES - 256 * 1024) throw tooLarge();
}

export const byteLength = (text: string) => new TextEncoder().encode(text).length;
/** Shorten text to a byte limit without splitting a character. */
export function truncateBytes(text: string, limit: number) {
  let size = 0;
  let result = '';
  for (const character of text) {
    size += byteLength(character);
    if (size > limit) break;
    result += character;
  }
  return result;
}
