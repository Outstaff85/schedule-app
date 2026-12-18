// The full-screen scanner (docs/scan-plan.md → S9, the owner's template "6 · Camera — selected photo grows",
// 2026-10-26; the tiles as the owner picked them, 2026-12-18 — design C of six, before and after a tap): the strip
// of the photos taken, above the bottom bar — each a square tile with a dark band at its foot: its type and the
// model's % in the model's colour (green when sure, amber below SURE; a spinner while it is being read), a thin line
// in that colour under it, a tick once Looks good was tapped on it, and what the host adds under it (`note`: the
// site's "Not saved" on a page typed Other, the super-admin's model chip).
//
// A tap on a photo makes it larger, the same band at its foot, and puts a column of buttons beside it, never over the
// picture — Open (the page large: PageView, the type chips, Looks good), Fix corners (the corner editor; not on a
// page the host kept: its photo is gone) and a red Delete (no question: the Undo snack). A tap on it again, or on
// another photo, shrinks it. The newest photo is scrolled into view as it comes (unless one is grown), the grown one
// when it grows.
import * as React from 'react';
import { IconBorderCorners, IconCheck, IconFocus2, IconTrash } from '@tabler/icons-react';
import { cn } from '@/lib/utils';
import { tr } from '@/lib/i18n';
import { Spinner } from '@/components/ui/spinner';
import { DOCTYPE_LABELS } from '../engine/doctypes';
import { percent } from './PageView';
import { kindOf, type UiPage } from './useScanSession';

/** The model is sure of a type from here (the % in green; amber below). */
export const SURE = 0.9;

/** The tiles' sizes (owner, 2026-12-18, design C of six): a small photo is a 76×76 square; the photo tapped grows to
 * 150×170 with its buttons in a column beside it. The page is drawn whole above the band in either. */
export const THUMB = 76;
export const THUMB_GROWN = { w: 150, h: 170 };
const BAND = { small: 22, grown: 28 };

/** The model's % when the type shown is the model's, else null. */
function modelPct(page: UiPage): number | null {
  const kind = kindOf(page);
  return kind && kind === page.model && page.conf != null ? page.conf : null;
}

/** A photo's foot (design C, small and grown alike): its type and the model's % on a dark band — a spinner while it
 * is read —, and a 3px line under it in the model's colour (green sure, amber below SURE; none without the model's %). */
function Foot({ page, grown }: { page: UiPage; grown: boolean }) {
  const kind = kindOf(page), pct = modelPct(page);
  const reading = page.reading && !page.chosen;
  const tone = pct != null && pct >= SURE ? 'ok' : 'warn';
  return (
    <>
      <span data-testid="scan-thumb-type" style={{ height: grown ? BAND.grown : BAND.small }}
        className={cn('absolute inset-x-0 bottom-0 flex items-center justify-center gap-1 bg-background/90 px-1 pb-[3px] font-semibold leading-none text-ink',
          grown ? 'text-[13px]' : 'text-[11px]')}>
        {reading
          ? <Spinner data-reading className="size-3" />
          : <>
              <span data-testid="scan-thumb-kind" className="min-w-0 truncate">{kind ? tr(DOCTYPE_LABELS[kind]) : tr('Unknown type')}</span>
              {pct != null && <span data-testid="scan-thumb-pct" data-pct={percent(pct)} className={cn('shrink-0 font-mono font-normal', tone === 'ok' ? 'text-ok' : 'text-warn',
                grown ? 'text-[12px]' : 'text-[10px]')}>{percent(pct)}</span>}
            </>}
      </span>
      {!reading && pct != null && <span aria-hidden className={cn('absolute inset-x-0 bottom-0 h-[3px]', tone === 'ok' ? 'bg-ok' : 'bg-warn')} />}
    </>
  );
}

const SIDE_BTN = 'grid size-10 place-items-center rounded-[var(--radius-md)] border border-[var(--glass-edge)]';

export function Thumbs({ pages, selected, onSelect, onOpen, onFix, onDelete, note, locked }: {
  pages: UiPage[];
  /** the photo grown, null when none */
  selected: string | null;
  onSelect: (id: string | null) => void;
  /** open the page large (its type and % tapped) */
  onOpen: (id: string) => void;
  onFix: (id: string) => void;
  onDelete: (id: string) => void;
  note?: (p: UiPage) => React.ReactNode;
  /** nothing can be done on the photos (Done at work) */
  locked?: boolean;
}) {
  const strip = React.useRef<HTMLDivElement>(null);
  const last = pages.length ? pages[pages.length - 1].id : '';
  React.useEffect(() => {
    const el = strip.current;
    if (el && last && !selected) el.scrollTo({ left: el.scrollWidth, behavior: 'smooth' });
  }, [last, selected]);
  React.useEffect(() => {
    const el = selected && strip.current ? strip.current.querySelector<HTMLElement>('[data-testid="scan-thumb"][data-selected]') : null;
    el?.scrollIntoView?.({ inline: 'center', block: 'nearest', behavior: 'smooth' });
  }, [selected]);
  if (!pages.length) return null;
  return (
    <div ref={strip} data-testid="scan-thumbs" className="flex items-end gap-2.5 overflow-x-auto px-4 pb-2.5 pt-3 [scrollbar-width:none]">
      {pages.map((p, i) => {
        const grown = selected === p.id, w = grown ? THUMB_GROWN.w : THUMB, h = grown ? THUMB_GROWN.h : THUMB, kind = kindOf(p);
        const toggle = () => { if (!locked) onSelect(grown ? null : p.id); };
        const act = (fn: (id: string) => void) => (e: React.MouseEvent) => { e.stopPropagation(); if (!locked) fn(p.id); };
        return (
          <div key={p.id} role="button" tabIndex={0} data-testid="scan-thumb" data-id={p.id} data-looked={p.looked || undefined}
            data-kind={!p.reading || p.chosen ? kind || undefined : undefined} data-kept={p.kept || undefined} data-selected={grown || undefined}
            aria-label={tr('Page {n}', { n: i + 1 })} aria-pressed={grown}
            onClick={toggle}
            onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggle(); } }}
            className="grid shrink-0 cursor-pointer justify-items-start gap-1.5 outline-none">
            <span className="flex items-center gap-2">
              <span data-testid="scan-thumb-pic" className={cn('relative grid place-items-center overflow-hidden rounded-[var(--radius-md)] border border-white/15 bg-sheet shadow-[var(--shadow-glass)] transition-[width,height] duration-200',
                grown && 'outline outline-2 outline-offset-2 outline-[var(--cyan-text)]')} style={{ width: w, height: h }}>
                {p.src
                  ? <img src={p.src} alt="" draggable={false} className="size-full object-contain" style={{ paddingBottom: grown ? BAND.grown : BAND.small }} />
                  : <Spinner className="size-4" />}
                {p.looked && <span data-testid="scan-thumb-looked" className="absolute right-1 top-1 grid size-4 place-items-center rounded-full bg-ok text-[var(--tick-mark)]"><IconCheck className="size-3" stroke={3} /></span>}
                <Foot page={p} grown={grown} />
              </span>
              {grown && (
                <span data-testid="scan-thumb-bar" className="grid gap-2">
                  <button type="button" data-testid="scan-thumb-open" aria-label={tr('Open')} title={tr('Open')} onClick={act(onOpen)}
                    className={cn(SIDE_BTN, 'bg-background/80 text-ink')}>
                    <IconFocus2 className="size-5" />
                  </button>
                  {!p.kept && (
                    <button type="button" data-testid="scan-thumb-fix" aria-label={tr('Fix corners')} title={tr('Fix corners')} onClick={act(onFix)}
                      className={cn(SIDE_BTN, 'bg-background/80 text-ink')}>
                      <IconBorderCorners className="size-5" />
                    </button>
                  )}
                  <button type="button" data-testid="scan-thumb-delete" aria-label={tr('Delete')} title={tr('Delete')} onClick={act(onDelete)}
                    className={cn(SIDE_BTN, 'bg-bad/90 text-ink')}>
                    <IconTrash className="size-5" />
                  </button>
                </span>
              )}
            </span>
            {note && note(p)}
          </div>
        );
      })}
    </div>
  );
}
