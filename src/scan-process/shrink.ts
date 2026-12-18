// The smaller copies of a page the AI is sent (docs/scan.md → Reading): a whole-page read (aiReadDoc, aiReadSefach,
// aiReadVisa) gets a copy at most AI_COPY_MAX on its long side — the AI scales a larger picture down to about that
// itself, so a picked photo or PDF page at full size only costs upload —, and the kind-and-turn question
// (aiDetectAlign) one at most DETECT_MAX. The zoomed re-reads' crops, the stored pages, Form 101 and the archive
// keep the full page. A page that fits already is sent as it is (a camera shot, ≤ 1280 px: unchanged).
import { blobB64 } from '@/scan/jpeg';
import type { Img } from './types';

export const AI_COPY_MAX = 1568, AI_COPY_QUALITY = 0.85;
export const DETECT_MAX = 800, DETECT_QUALITY = 0.8;

/** The size a w×h picture is scaled to so its long side is at most max, or null when it fits already. */
export function fitSize(w: number, h: number, max: number): { w: number; h: number } | null {
  const long = Math.max(w, h);
  if (!(long > max) || !(w > 0 && h > 0)) return null;
  const k = max / long;
  return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) };
}

/** The page at most max on its long side, as a JPEG of that quality; the page itself when it fits (or on any
 *  failure — it is then sent as it is). */
export async function shrinkImage(img: Img, max: number, quality: number): Promise<Img> {
  try {
    const im = new Image(); im.src = 'data:' + img.mediaType + ';base64,' + img.b64; await im.decode();
    const f = fitSize(im.naturalWidth, im.naturalHeight, max);
    if (!f) { im.src = ''; return img; }
    const c = document.createElement('canvas'); c.width = f.w; c.height = f.h;
    const g = c.getContext('2d')!;
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
    g.drawImage(im, 0, 0, f.w, f.h); im.src = '';
    const blob = await new Promise<Blob | null>(r => c.toBlob(r, 'image/jpeg', quality));
    c.width = c.height = 0;
    return blob ? { b64: await blobB64(blob), mediaType: 'image/jpeg' } : img;
  } catch { return img; }
}

// The AI copies made this scan, by the page's image (a ספח's two halves and a full read share one).
const copies = new Map<string, Promise<Img>>();
const COPIES_KEPT = 12;
/** A page's copy for a whole-page AI read (AI_COPY_MAX, AI_COPY_QUALITY), made once per page. */
export function aiCopy(img: Img): Promise<Img> {
  let p = copies.get(img.b64);
  if (!p) {
    p = shrinkImage(img, AI_COPY_MAX, AI_COPY_QUALITY);
    copies.set(img.b64, p);
    while (copies.size > COPIES_KEPT) copies.delete(copies.keys().next().value as string);
  }
  return p;
}
