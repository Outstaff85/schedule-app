// The Undo snack (docs/design/system/components/UndoSnack, og.css .og-snack):
// Delete never asks — the item goes at once and the snack offers Undo for 5 s
// (the gradient timer line runs out). The real delete (`commit`) is sent when
// the timer ends or when another delete replaces the snack; Undo calls
// `restore` instead. The old pages' undoDelete / finishUndo. A delete still
// waiting is also made when the page is hidden or goes away (visibilitychange →
// hidden, pagehide: a phone app swiped away within the 5 s) and on a firm switch
// or sign-out (the manager page calls finishUndo('commit') first), so it is
// started rather than dropped (a commit that calls the server is not waited for).
import * as React from 'react';
import { tr } from '@/lib/i18n';

type Pending = { id: number; text: string; commit: () => void; restore: () => void };
let pending: Pending | null = null;
let timer: number | undefined;
const subs = new Set<() => void>();
const emit = () => subs.forEach(f => f());
let seq = 0;

function finish(run: 'commit' | 'restore') {
  const p = pending;
  if (!p) return;
  window.clearTimeout(timer);
  pending = null;
  emit();
  p[run]();
}

/** The snack ended now (the old pages' finishUndo): its delete made (`commit`, default) or taken back
 *  (`restore`), and the snack closed — for a screen that goes away before the timer runs out (the scanner's
 *  Done), so no Undo is offered for a page that is already gone. Nothing when no snack is shown. */
export function finishUndo(run: 'commit' | 'restore' = 'commit') {
  finish(run);
}

// Hidden (a phone's app switch, a closed tab: fired before pagehide) or the page going away: the delete waiting
// is made now. pagehide is listened to in the capture phase, so it runs before the store's own pagehide
// listener (keepPendingOnDevice, src/manager/data/store.ts), which then keeps the save the commit started.
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', () => finish('commit'), true);
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') finish('commit');
  });
}

/** Shows "<text> · Undo" for 5 s; `commit` runs after, `restore` on Undo. */
export function undoDelete(text: string, commit: () => void, restore: () => void, ms = 5000) {
  if (pending) finish('commit');
  pending = { id: ++seq, text, commit, restore };
  timer = window.setTimeout(() => finish('commit'), ms);
  emit();
}

/** Mounted once per page, under everything else. */
export function UndoHost() {
  const p = React.useSyncExternalStore(f => { subs.add(f); return () => subs.delete(f); }, () => pending);
  const [shown, setShown] = React.useState(false);
  React.useEffect(() => {
    if (!p) { setShown(false); return; }
    setShown(false);
    const r = requestAnimationFrame(() => requestAnimationFrame(() => setShown(true)));
    return () => cancelAnimationFrame(r);
  }, [p?.id]);
  if (!p) return null;
  return (
    <div key={p.id} role="status" data-testid="undo-snack" className={shown ? 'og-snack open' : 'og-snack'}>
      <span className="og-snack-t">{p.text}</span>
      <button type="button" className="og-snack-u" onClick={() => finish('restore')}>{tr('Undo')}</button>
      <span className="og-snack-bar" />
    </div>
  );
}
