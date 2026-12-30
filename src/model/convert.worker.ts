// Converts pictures off the main thread. A large photo takes seconds on a slow computer, and the page would stand still.
import { convert } from './convert';

declare const FileReaderSync: new () => { readAsDataURL(blob: Blob): string };

self.onmessage = async ({ data: { id, source, limit } }: MessageEvent<{ id: number; source: Blob | string; limit: number }>) => {
  const reply = (message: object) => (self as unknown as Worker).postMessage({ id, ...message });
  try {
    reply({ picture: await convert(source, limit, async (image, width, height) => {
      const canvas = new OffscreenCanvas(width, height);
      const drawing = canvas.getContext('2d')!;
      drawing.imageSmoothingQuality = 'high';
      drawing.drawImage(image, 0, 0, width, height);
      return new FileReaderSync().readAsDataURL(await canvas.convertToBlob({ type: 'image/png' }));
    }) });
  } catch {
    // This browser cannot do it here, so the page does it.
    reply({ failed: true });
  }
};
