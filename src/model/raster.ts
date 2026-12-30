import { Fragment, type Node as PMNode } from 'prosemirror-model';
import { docFromJSON, docToJSON, type DocContentJSON } from './document';
import { imageSourceAllowed } from './input';
import { pictureStored, STORED_PIXELS, STORED_SIDE, storedContent } from './stored';

/** Phones make photos of up to 50 million pixels. The browser needs 4 bytes for each pixel while it reads a picture. */
const MAX_SOURCE = 51_000_000;
/** Also the most that the width and height on the page can be. */
const MAX_SIDE = 10_000;

export async function bitmap(source: Blob | string): Promise<ImageBitmap | null> {
  try {
    if (typeof source === 'string') {
      if (!imageSourceAllowed(source)) return null;
      const encoded = source.slice('data:image/png;base64,'.length);
      if (!source.startsWith('data:image/png;base64,')) return null;
      source = new Blob([Uint8Array.from(atob(encoded), byte => byte.charCodeAt(0))], { type:'image/png' });
    } else if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'].includes(source.type)) {
      return null;
    }
    // The browser decoder parses the file without loading a URL or issuing a fetch.
    const image = await createImageBitmap(source);
    if (image.width <= MAX_SIDE && image.height <= MAX_SIDE && image.width * image.height <= MAX_SOURCE) return image;
    image.close();
  } catch {
    return null;
  }
  return null;
}

/** A picture can have this much base64 text in an edit, so that it fits in one request. */
export const EDIT_PICTURE = 3_500_000;

export interface StoredPicture { src: string; width: number; height: number; smaller: boolean; blurred: boolean }

/** The width of the text on a usual page. A picture is rarely wider. */
const LINE = 624;

/** The picture as PNG, with the size it had, or null if it cannot be read. It gets fewer pixels when its text is over the limit. */
export async function storedPicture(source: Blob | string, limit = EDIT_PICTURE, onPage?: number): Promise<StoredPicture | null> {
  if (typeof source === 'string') {
    const [, type, data] = /^data:(image\/[a-z]+);base64,([a-z0-9+/]+=*)$/i.exec(source) ?? [];
    if (!data) return null;
    try { source = new Blob([Uint8Array.from(atob(data), byte => byte.charCodeAt(0))], { type: type.toLowerCase() }); } catch { return null; }
  }
  const image = await bitmap(source);
  if (!image) return null;
  try {
    const { width, height } = image;
    const canvas = document.createElement('canvas');
    for (let scale = Math.min(1, STORED_SIDE / width, STORED_SIDE / height, Math.sqrt(STORED_PIXELS / (width * height))); ;) {
      canvas.width = Math.max(1, Math.floor(width * scale));
      canvas.height = Math.max(1, Math.floor(height * scale));
      const drawing = canvas.getContext('2d');
      if (!drawing) return null;
      drawing.imageSmoothingQuality = 'high';
      drawing.drawImage(image, 0, 0, canvas.width, canvas.height);
      const src = canvas.toDataURL('image/png');
      if (src.length <= limit) return pictureStored(src) ? { src, width, height, smaller: scale < 1,
        blurred: scale < 1 && canvas.width < 0.9 * Math.min(onPage || width, LINE) } : null;
      scale *= Math.min(0.9, Math.sqrt(limit / src.length));
    }
  } finally { image.close(); }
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
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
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
