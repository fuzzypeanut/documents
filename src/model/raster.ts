import { Fragment, type Node as PMNode } from 'prosemirror-model';
import { imageSourceAllowed } from './input';
import { MAX_PICTURE, pictureStored } from './stored';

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
    if (image.width <= 6000 && image.height <= 6000 && image.width * image.height <= 16_000_000) return image;
    image.close();
  } catch {
    return null;
  }
  return null;
}

/** The pictures of one edit can have this much base64 text, so that the edit fits in one request. */
export const EDIT_PICTURES = 3_500_000;

export interface StoredPicture { src: string; width: number; height: number }

/** The picture as PNG, with the size it had, or null if it cannot be read. It gets fewer pixels when its text is over the limit. */
export async function storedPicture(source: Blob | string, limit = MAX_PICTURE): Promise<StoredPicture | null> {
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
    for (let scale = 1; ;) {
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const drawing = canvas.getContext('2d');
      if (!drawing) return null;
      drawing.imageSmoothingQuality = 'high';
      drawing.drawImage(image, 0, 0, canvas.width, canvas.height);
      const src = canvas.toDataURL('image/png');
      if (src.length <= limit) return pictureStored(src) ? { src, width, height } : null;
      if (canvas.width === 1 && canvas.height === 1) return null;
      scale *= Math.min(0.9, Math.sqrt(limit / src.length));
    }
  } finally { image.close(); }
}

function sourcesOf(content: Fragment): string[] {
  const sources: string[] = [];
  content.descendants(node => { if (node.type.name === 'image') sources.push(node.attrs.src); });
  return sources;
}

const total = (sources: string[]) => sources.reduce((sum, source) => sum + source.length, 0);

/** Whether every picture can be stored as it is, and all of them in one edit. */
export function picturesStored(content: Fragment, limit = EDIT_PICTURES): boolean {
  const sources = sourcesOf(content);
  return total(sources) <= limit && sources.every(pictureStored);
}

/** The content with its pictures as the service stores them, and how many had to be left out. */
export async function storedPictures(content: Fragment, limit = EDIT_PICTURES): Promise<{ content: Fragment; left: number }> {
  const sources = sourcesOf(content);
  const pictures = new Map<string, { src: string; width?: number; height?: number } | null>();
  for (const source of sources) if (!pictures.has(source)) pictures.set(source, pictureStored(source) ? { src: source } : await storedPicture(source));
  if (total(sources.map(source => pictures.get(source)?.src ?? '')) > limit) {
    const share = Math.floor(limit / sources.length);
    for (const [source, picture] of pictures) if (picture && picture.src.length > share) pictures.set(source, await storedPicture(source, share));
  }
  let left = 0;
  const visit = (fragment: Fragment): Fragment => {
    const nodes: PMNode[] = [];
    fragment.forEach(node => {
      if (node.type.name !== 'image') return void nodes.push(node.isText ? node : node.copy(visit(node.content)));
      const picture = pictures.get(node.attrs.src);
      if (!picture) return void left++;
      // A picture with fewer pixels keeps its size on the page.
      const size = node.attrs.width || node.attrs.height ? {} : { width: picture.width ?? null, height: picture.height ?? null };
      nodes.push(node.type.create({ ...node.attrs, ...size, src: picture.src }, null, node.marks));
    });
    return Fragment.fromArray(nodes);
  };
  return { content: visit(content), left };
}

export const leftPictures = (count: number) =>
  (count === 1 ? 'A picture was' : count + ' pictures were') + ' left out. Documents stores PNG, JPEG, WebP, GIF and AVIF within the supported size.';
