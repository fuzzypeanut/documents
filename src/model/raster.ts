import { Fragment, type Node as PMNode } from 'prosemirror-model';
import { imageSourceAllowed } from './input';
import { pictureStored } from './stored';

/** The longest side of a picture that another application may give. */
export const MAX_CONTENT_SIDE = 8192;

export async function bitmap(source: Blob | string, side = 6000): Promise<ImageBitmap | null> {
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
    if (image.width <= side && image.height <= side && image.width * image.height <= 16_000_000) return image;
    image.close();
  } catch {
    return null;
  }
  return null;
}

/** A picture can have this much base64 text in an edit, so that it fits in one request. */
export const EDIT_PICTURE = 3_500_000;

export interface StoredPicture { src: string; width: number; height: number }

/** The picture as PNG, with the size it had, or null if it cannot be read. It gets fewer pixels when its text is over the limit. */
export async function storedPicture(source: Blob | string, limit = EDIT_PICTURE): Promise<StoredPicture | null> {
  if (typeof source === 'string') {
    const [, type, data] = /^data:(image\/[a-z]+);base64,([a-z0-9+/]+=*)$/i.exec(source) ?? [];
    if (!data) return null;
    try { source = new Blob([Uint8Array.from(atob(data), byte => byte.charCodeAt(0))], { type: type.toLowerCase() }); } catch { return null; }
  }
  const image = await bitmap(source, MAX_CONTENT_SIDE);
  if (!image) return null;
  try {
    const { width, height } = image;
    const canvas = document.createElement('canvas');
    // A side can have 6000 pixels in the service.
    for (let scale = Math.min(1, 6000 / width, 6000 / height); ;) {
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const drawing = canvas.getContext('2d');
      if (!drawing) return null;
      drawing.imageSmoothingQuality = 'high';
      drawing.drawImage(image, 0, 0, canvas.width, canvas.height);
      const src = canvas.toDataURL('image/png');
      if (src.length <= limit) return pictureStored(src) ? { src, width, height } : null;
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
export async function storedPictures(content: Fragment, limit = EDIT_PICTURE): Promise<{ content: Fragment; left: number }> {
  let left = 0;
  const visit = async (fragment: Fragment): Promise<Fragment> => {
    const nodes: PMNode[] = [];
    for (const node of fragment.content) {
      const { src, width, height } = node.attrs;
      if (node.type.name !== 'image') nodes.push(node.isText ? node : node.copy(await visit(node.content)));
      else if (src.length <= limit && pictureStored(src)) nodes.push(node);
      else {
        const picture = await storedPicture(src, limit);
        // A picture with fewer pixels keeps its size on the page.
        if (picture) nodes.push(node.type.create({ ...node.attrs, ...(width || height ? {} : { width: picture.width, height: picture.height }), src: picture.src }, null, node.marks));
        else left++;
      }
    }
    return Fragment.fromArray(nodes);
  };
  return { content: await visit(content), left };
}

export const leftPictures = (count: number) =>
  (count === 1 ? 'A picture was' : count + ' pictures were') + ' left out. Documents stores PNG, JPEG, WebP, GIF and AVIF within the supported size.';
