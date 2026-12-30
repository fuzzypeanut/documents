/** The service accepts pictures up to this size. */
export const STORED_SIDE = 6000, STORED_PIXELS = 16_000_000;
/** Phones make photos of up to 50 million pixels. The browser needs 4 bytes for each pixel while it reads a picture. */
const MAX_SOURCE = 51_000_000;
/** Also the most that the width and height on the page can be. */
const MAX_SIDE = 10_000;

/** The bytes of base64 text. A loop is many times faster here than Uint8Array.from with a function. */
export function bytesOf(base64: string): Uint8Array<ArrayBuffer> {
  const text = atob(base64), bytes = new Uint8Array(text.length);
  for (let at = 0; at < text.length; at++) bytes[at] = text.charCodeAt(at);
  return bytes;
}

export interface Converted { src: string; width: number; height: number; across: number }

/** Reads a picture. Null for one that is damaged or too large. */
export async function decode(source: Blob): Promise<ImageBitmap | null> {
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'].includes(source.type)) return null;
  try {
    // The browser decoder parses the file without loading a URL or issuing a fetch.
    const image = await createImageBitmap(source);
    if (image.width <= MAX_SIDE && image.height <= MAX_SIDE && image.width * image.height <= MAX_SOURCE) return image;
    image.close();
  } catch { /* It is damaged. */ }
  return null;
}

/** The picture as the address of a PNG, with fewer pixels when that text is over the limit, and its width in pixels. */
export async function convert(source: Blob | string, limit: number,
    encode: (image: ImageBitmap, width: number, height: number) => string | null | Promise<string | null>): Promise<Converted | null> {
  if (typeof source === 'string') {
    const [, type, data] = /^data:(image\/[a-z]+);base64,([a-z0-9+/]+=*)$/i.exec(source) ?? [];
    if (!data) return null;
    try { source = new Blob([bytesOf(data)], { type: type.toLowerCase() }); } catch { return null; }
  }
  const image = await decode(source);
  if (!image) return null;
  try {
    const { width, height } = image;
    for (let scale = Math.min(1, STORED_SIDE / width, STORED_SIDE / height, Math.sqrt(STORED_PIXELS / (width * height))); ;) {
      const across = Math.max(1, Math.floor(width * scale));
      const src = await encode(image, across, Math.max(1, Math.floor(height * scale)));
      if (!src) return null;
      if (src.length <= limit) return { src, width, height, across };
      scale *= Math.min(0.9, Math.sqrt(limit / src.length));
    }
  } finally { image.close(); }
}
