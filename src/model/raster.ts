import { imageSourceAllowed } from './input';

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
