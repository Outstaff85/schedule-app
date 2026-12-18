// A print page (the exports' "PDF") in a new window. A browser lets a window open
// only on the tap itself (user activation), so an export that first loads data
// opens the window at once — `openPrintWindow`, showing `preparing` — and writes
// the page into it when the data is in (`writePrintPage`); a failed load closes it
// (docs/accounting.md → Exports).
import { esc } from './utils';

/** Opens the window now, on the tap, with a "Preparing…" line; null when the browser blocked it. */
export function openPrintWindow(preparing: string): Window | null {
  const win = window.open('', '_blank');
  if (!win) return null;
  try {
    win.document.write(`<!DOCTYPE html><html><head><meta charset="UTF-8"><title>${esc(preparing)}</title></head><body style="font-family:Arial,sans-serif;padding:20px;color:#555">${esc(preparing)}</body></html>`);
    win.document.close();
  } catch { /* the page is written later all the same */ }
  return win;
}

/** Writes a whole page into a window opened before and asks it to print; false when the window is gone (closed meanwhile). */
export function writePrintPage(win: Window, html: string, delay = 400): boolean {
  if (win.closed) return false;
  try {
    win.document.open(); win.document.write(html); win.document.close();
  } catch { return false; }
  setTimeout(() => { try { win.print(); } catch { /* closed meanwhile */ } }, delay);
  return true;
}
