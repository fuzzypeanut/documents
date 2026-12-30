import { Fragment, type Node as PMNode } from 'prosemirror-model';
import { bytesOf, convert, decode, type Converted } from './convert';
import { docFromJSON, docToJSON, type DocContentJSON } from './document';
import { imageSourceAllowed } from './input';
import { pictureStored, storedContent } from './stored';

export async function bitmap(source: string): Promise<ImageBitmap | null> {
  if (!imageSourceAllowed(source) || !source.startsWith('data:image/png;base64,')) return null;
  try {
    return await decode(new Blob([bytesOf(source.slice('data:image/png;base64,'.length))], { type: 'image/png' }));
  } catch { return null; }
}

declare const __FP_NATIVE__: boolean;
type Answer = { id: number; picture?: Converted | null; failed?: true };
let worker: Worker | null | undefined;
let resting: ReturnType<typeof setTimeout>;
let jobs = 0;
const waiting = new Map<number, (answer: Answer | null) => void>();

/** Far more than a picture needs on a slow computer. */
const JOB_LIMIT = 60_000;

/** Ends the worker. The page itself does what was waiting. After a stuck picture, the next one gets a new worker. */
function endWorker(broken: boolean) {
  worker?.terminate();
  if (worker) worker = broken ? null : undefined;
  for (const answer of [...waiting.values()]) answer(null);
}

/** Null when this browser cannot convert pictures in a worker. */
function inWorker(source: Blob | string, limit: number): Promise<Answer | null> | null {
  if (typeof Worker === 'undefined' || worker === null) return null;
  try {
    worker ??= typeof __FP_NATIVE__ !== 'undefined' && __FP_NATIVE__
      // The signed module is one file. Without a document it is the worker.
      ? new Worker(import.meta.url, { type: 'module' })
      : new Worker(new URL('./convert.worker.ts', import.meta.url), { type: 'module' });
  } catch {
    worker = null;
    return null;
  }
  clearTimeout(resting);
  worker.onmessage = ({ data }: MessageEvent<Answer>) => waiting.get(data.id)?.(data);
  worker.onerror = () => endWorker(true);
  const id = ++jobs, stuck = setTimeout(() => endWorker(false), JOB_LIMIT);
  return new Promise(resolve => {
    waiting.set(id, answer => {
      waiting.delete(id);
      clearTimeout(stuck);
      // The worker holds memory, so it goes when no more pictures come.
      if (!waiting.size) { clearTimeout(resting); resting = setTimeout(() => endWorker(false), 10_000); }
      resolve(answer);
    });
    worker!.postMessage({ id, source, limit });
  });
}

function encode(image: ImageBitmap, width: number, height: number): string | null {
  const canvas = Object.assign(document.createElement('canvas'), { width, height });
  const drawing = canvas.getContext('2d');
  if (!drawing) return null;
  drawing.imageSmoothingQuality = 'high';
  drawing.drawImage(image, 0, 0, width, height);
  return canvas.toDataURL('image/png');
}

/** A picture can have this much base64 text in an edit, so that it fits in one request. */
export const EDIT_PICTURE = 3_500_000;

export interface StoredPicture { src: string; width: number; height: number; smaller: boolean; blurred: boolean }

/** The width of the text on a usual page. A picture is rarely wider. */
const LINE = 624;

/** The picture as PNG, with the size it had, or null if it cannot be read. It gets fewer pixels when its text is over the limit. */
export async function storedPicture(source: Blob | string, limit = EDIT_PICTURE, onPage?: number): Promise<StoredPicture | null> {
  const answer = await inWorker(source, limit);
  const picture = answer && !answer.failed ? answer.picture : await convert(source, limit, encode);
  if (!picture || !pictureStored(picture.src)) return null;
  const { src, width, height, across } = picture, smaller = across < width;
  return { src, width, height, smaller, blurred: smaller && across < 0.9 * Math.min(onPage || width, LINE) };
}

/** Whether every picture can be stored as it is. */
export function picturesStored(content: Fragment, limit = EDIT_PICTURE): boolean {
  let stored = true;
  content.descendants(node => { if (node.type.name === 'image') stored &&= node.attrs.src.length <= limit && pictureStored(node.attrs.src); });
  return stored;
}

/** The content with its pictures as the service stores them, and how many had to be left out. */
export async function storedPictures(content: Fragment, limit = EDIT_PICTURE): Promise<{ content: Fragment; left: number; smaller: boolean; blurred: boolean }> {
  let left = 0, smaller = false, blurred = false;
  const visit = async (fragment: Fragment): Promise<Fragment> => {
    const nodes: PMNode[] = [];
    for (const node of fragment.content) {
      const { src, width, height } = node.attrs;
      if (node.type.name !== 'image') nodes.push(node.isText ? node : node.copy(await visit(node.content)));
      else if (src.length <= limit && pictureStored(src)) nodes.push(node);
      else {
        const picture = await storedPicture(src, limit, width);
        smaller ||= !!picture?.smaller;
        blurred ||= !!picture?.blurred;
        // A picture with fewer pixels keeps its size on the page.
        if (picture) nodes.push(node.type.create({ ...node.attrs, ...(width || height ? {} : { width: picture.width, height: picture.height }), src: picture.src }, null, node.marks));
        else left++;
      }
    }
    return Fragment.fromArray(nodes);
  };
  return { content: await visit(content), left, smaller, blurred };
}

export const PICTURE_LIMITS = 'Use PNG, JPEG, WebP, GIF or AVIF with at most 51 million pixels and 10,000 pixels on each side.';
export const leftPictures = (count: number) =>
  (count === 1 ? 'A picture was' : count + ' pictures were') + ' left out. ' + PICTURE_LIMITS;

export const NOT_INSERTED = 'The picture was not inserted, because another document was opened or this one cannot be edited any more.';
export const SMALLER_PICTURES = 'Large pictures get fewer pixels, so that the document can be saved. Their size on the page stays.';
export const BLURRED_PICTURES = 'The pictures in this file were made much smaller to fit and may look blurred. Keep the original file.';
/** A request to the service has at most 4 MiB. The rest is for the title and the authors of imported changes. */
const IMPORT_SIZE = 4_000_000;
/** With less text than this, a picture shows nothing useful. */
const LEAST_PICTURE = 30_000;

/** The text that each picture can have at most, so that all of them have room. Small ones leave their share to the others. */
export function pictureShare(sizes: number[], room: number): number {
  const sorted = [...sizes].sort((a, b) => a - b);
  for (const [i, size] of sorted.entries()) {
    const share = Math.floor(room / (sorted.length - i));
    if (size > share) return share;
    room -= size;
  }
  return 0;
}

/** An imported document as the service stores it, small enough for one request together with its comments. */
export async function storedImport(source: DocContentJSON, comments: unknown = [], noted: string[] = []): Promise<{ content: DocContentJSON; warnings: string[] }> {
  // Pictures are counted by their length, since writing and encoding megabytes of them would hold up the page.
  const bytes = (value: unknown) => {
    let pictures = 0;
    const text = JSON.stringify(value, (key, field) => key === 'src' && typeof field === 'string' && field.startsWith('data:image/png;base64,') ? (pictures += field.length, '') : field);
    return pictures + new TextEncoder().encode(text).length;
  };
  const doc = docFromJSON(source);
  let { content, left, smaller, blurred } = await storedPictures(storedContent(doc.content));
  const sizes: number[] = [];
  content.descendants(node => { if (node.type.name === 'image') sizes.push(node.attrs.src.length); });
  const size = bytes(docToJSON(doc.copy(content))) + bytes(comments);
  if (size > IMPORT_SIZE) {
    const share = pictureShare(sizes, IMPORT_SIZE - size + sizes.reduce((sum, length) => sum + length, 0));
    if (share < LEAST_PICTURE) throw new Error('This file has too much text or too many pictures. About 4 MB can be imported at a time, so divide the file and import its parts.');
    const fitted = await storedPictures(content, share);
    content = fitted.content;
    left += fitted.left;
    smaller = true;
    blurred ||= fitted.blurred;
  }
  const warnings = new Set(noted);
  if (left) warnings.add(leftPictures(left));
  if (smaller) warnings.add(SMALLER_PICTURES);
  if (blurred) warnings.add(BLURRED_PICTURES);
  if (warnings.has(BLURRED_PICTURES)) warnings.delete(SMALLER_PICTURES);
  return { content: docToJSON(doc.copy(content)), warnings: [...warnings] };
}
