// A cut page's picture as JPEG, made once per canvas (docs/scan.md → The scan window): the strip's thumbnail and the
// page the window keeps (its base64 for the AI and the phone's keep) are the same blob, so a page is encoded once —
// a page turned upright is a new canvas, encoded once more.
const made = new WeakMap<object, Promise<Blob>>();
/** The quality of a page's JPEG. */
export const PAGE_JPEG_QUALITY = 0.9;

/** The canvas's picture as a JPEG blob at PAGE_JPEG_QUALITY, made once (a failure is not kept: asked again next time). */
export function pageJpeg(c: OffscreenCanvas): Promise<Blob> {
  let p = made.get(c);
  if (!p) {
    p = c.convertToBlob({ type: 'image/jpeg', quality: PAGE_JPEG_QUALITY });
    made.set(c, p);
    p.catch(() => { if (made.get(c) === p) made.delete(c); });
  }
  return p;
}

/** A blob as base64 (no data: prefix), read off the main thread's busy loop by FileReader. */
export function blobB64(b: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => { const s = String(r.result || ''); resolve(s.slice(s.indexOf(',') + 1)); };
    r.onerror = () => reject(r.error || new Error('the picture could not be read'));
    r.readAsDataURL(b);
  });
}

/** A canvas as JPEG base64 (no data: prefix): at PAGE_JPEG_QUALITY the page's one blob (pageJpeg), another quality
 *  (a lighter try when the phone is low on memory) made on its own. */
export async function jpegB64(c: OffscreenCanvas, quality: number = PAGE_JPEG_QUALITY): Promise<string> {
  return blobB64(quality === PAGE_JPEG_QUALITY ? await pageJpeg(c) : await c.convertToBlob({ type: 'image/jpeg', quality }));
}
