// The full-screen scanner (docs/scan-plan.md → S9, the owner's template "6 · Camera — selected photo grows",
// 2026-10-26; the tiles as the owner picked them, 2026-12-18): the strip of the photos taken, above the bottom bar —
// each a square tile with its type on a band at its foot and a thin line in the model's colour under it (green when
// sure, amber below SURE; a spinner while it is being read), a tick once Looks good was tapped on it, and what the
// host adds under it (`note`: the site's "Not saved" on a page typed Other, the super-admin's model chip).
//
// A tap on a photo makes it a larger square: its type at its top left, the model's % at its bottom right, and under
// it a glass bar — Open (the page large: PageView, the type chips, Looks good), Corners (the corner editor; not on a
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

/** The tiles' sides (owner, 2026-12-18, his picks of six designs): a small photo is a square (design C), the type
 * written on a dark band at its foot and a thin line under it — green when the model is sure, amber below SURE —; the
 * photo tapped is a larger square (design F) with its type at its top left, the model's % at its bottom right, and
 * its buttons on a glass bar under it, never over the picture. The page is drawn whole inside either square. */
export const THUMB = 76;
export const THUMB_GROWN = 96;

/** The model's % when the type shown is the model's, else null. */
function modelPct(page: UiPage): number | null {
  const kind = kindOf(page);
  return kind && kind === page.model && page.conf != null ? page.conf : null;
}

/** A small photo's foot (design C): its type on a dark band — a spinner while it is read —, and a 3px line under it
 * in the model's colour (green sure, amber below SURE; none without the model's %). The % itself is the line's
 * label (scan-thumb-pct: its aria-label and data-pct). */
function Foot({ page }: { page: UiPage }) {
  const kind = kindOf(page), pct = modelPct(page);
  const reading = page.reading && !page.chosen;
  return (
    <>
      <span data-testid="scan-thumb-type" className="absolute inset-x-0 bottom-0 grid h-[22px] place-items-center bg-background/90 px-1 pb-[3px] text-[11px] font-semibold leading-none text-ink">
        {reading ? <Spinner data-reading className="size-3" /> : <span className="max-w-full truncate">{kind ? tr(DOCTYPE_LABELS[kind]) : tr('Unknown type')}</span>}
      </span>
      {!reading && pct != null &&
        <span data-testid="scan-thumb-pct" data-pct={percent(pct)} aria-label={percent(pct)} className={cn('absolute inset-x-0 bottom-0 h-[3px]', pct >= SURE ? 'bg-ok' : 'bg-warn')} />}
    </>
  );
}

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
        const grown = selected === p.id, side = grown ? THUMB_GROWN : THUMB, pct = modelPct(p), kind = kindOf(p);
        const reading = p.reading && !p.chosen;
        const toggle = () => { if (!locked) onSelect(grown ? null : p.id); };
        const act = (fn: (id: string) => void) => (e: React.MouseEvent) => { e.stopPropagation(); if (!locked) fn(p.id); };
        return (
          <div key={p.id} role="button" tabIndex={0} data-testid="scan-thumb" data-id={p.id} data-looked={p.looked || undefined}
            data-kind={!p.reading || p.chosen ? kind || undefined : undefined} data-kept={p.kept || undefined} data-selected={grown || undefined}
            aria-label={tr('Page {n}', { n: i + 1 })} aria-pressed={grown}
            onClick={toggle}
            onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggle(); } }}
            className="grid shrink-0 cursor-pointer justify-items-start gap-2 outline-none">
            <span className={cn('relative grid place-items-center overflow-hidden rounded-[var(--radius-md)] border border-white/15 bg-sheet shadow-[var(--shadow-glass)] transition-[width,height] duration-200',
              grown && 'outline outline-2 outline-offset-2 outline-[var(--cyan-text)]')} style={{ width: side, height: side }}>
              {p.src
                ? <img src={p.src} alt="" draggable={false} className={cn('size-full object-contain', !grown && 'pb-[22px]')} />
                : <Spinner className="size-4" />}
              {p.looked && <span data-testid="scan-thumb-looked" className="absolute right-1 top-1 grid size-4 place-items-center rounded-full bg-ok text-[var(--tick-mark)]"><IconCheck className="size-3" stroke={3} /></span>}
              {grown
                ? <>
                    <span data-testid="scan-thumb-kind" className="absolute left-1 top-1 max-w-[calc(100%-8px)] truncate rounded-[var(--radius-sm)] bg-background/90 px-1.5 py-0.5 text-[11px] font-semibold text-ink">
                      {reading ? tr('Reading…') : kind ? tr(DOCTYPE_LABELS[kind]) : tr('Unknown type')}
                    </span>
                    {!reading && pct != null &&
                      <span data-testid="scan-thumb-pct" data-pct={percent(pct)} className={cn('absolute bottom-1 right-1 rounded-[var(--radius-sm)] bg-background/90 px-1.5 py-0.5 font-mono text-[11px]', pct >= SURE ? 'text-ok' : 'text-warn')}>{percent(pct)}</span>}
                  </>
                : <Foot page={p} />}
            </span>
            {grown && (
              <span data-testid="scan-thumb-bar" className="flex gap-1.5 rounded-[var(--radius-lg)] border border-[var(--glass-edge)] bg-[var(--glass-menu)] p-1 backdrop-blur-md">
                <button type="button" data-testid="scan-thumb-open" onClick={act(onOpen)}
                  className="inline-flex h-9 items-center gap-1.5 rounded-[var(--radius-md)] border border-[var(--glass-edge)] bg-[var(--glass)] px-2.5 text-[13px] font-semibold text-ink">
                  <IconFocus2 className="size-[18px]" />{tr('Open')}
                </button>
                {!p.kept && (
                  <button type="button" data-testid="scan-thumb-fix" aria-label={tr('Fix corners')} onClick={act(onFix)}
                    className="inline-flex h-9 items-center gap-1.5 rounded-[var(--radius-md)] border border-[var(--glass-edge)] bg-[var(--glass)] px-2.5 text-[13px] font-semibold text-ink">
                    <IconBorderCorners className="size-[18px]" />{tr('Corners')}
                  </button>
                )}
                <button type="button" data-testid="scan-thumb-delete" aria-label={tr('Delete')} onClick={act(onDelete)}
                  className="grid size-9 place-items-center rounded-[var(--radius-md)] border border-[var(--glass-edge)] bg-bad/25 text-[var(--red-soft)]">
                  <IconTrash className="size-[18px]" />
                </button>
              </span>
            )}
            {note && note(p)}
          </div>
        );
      })}
    </div>
  );
}
