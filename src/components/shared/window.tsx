// Window: every window of the app in one component — a bottom sheet (Drawer)
// on a phone, a centred glass window (Dialog) on a computer; closed by a tap
// on the backdrop (and a swipe down on a phone); no ✕, no Cancel. The content,
// title and the one primary button at the end are the same on both.
// `wide` (V7, a computer): 680px instead of 480 — an editor with its fields in two columns.
// A window opened from another one goes back to it: the caller keeps which
// window is open, so closing the second re-opens the first (CLAUDE.md template).
// `full` (the scanner, docs/scan-plan.md → S9): the whole screen on a phone and a
// computer alike — no backdrop to tap (nothing is outside it; a plain ground under
// it only locks the page's scroll), closed by a swipe down from its top band or
// Escape; still no ✕ and no Cancel. The title is for screen readers only; the
// content draws its own bars. `bare` (the scanner's first menu, owner 2026-12-09): the
// full window not drawn — the page shows dimmed through it, no band — so only what
// the content floats over it (a small card) is seen; the content closes on a tap
// outside its card itself.
import * as React from 'react';
import { Dialog as DialogPrimitive } from 'radix-ui';
import { cn } from '@/lib/utils';
import { useIsPhone } from '@/hooks/use-phone';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Drawer, DrawerContent, DrawerDescription, DrawerFooter, DrawerHeader, DrawerTitle } from '@/components/ui/drawer';

/** How far down (px) a swipe must go to close a full window — or less, when it is a quick flick (FLICK px/ms). */
const FULL_SWIPE = 60;
const FLICK = 0.45;
/** Where a swipe down never starts: a field, the camera, a picture being drawn on, a drag surface of its own
 * (touch-none: the corner editor) or a .no-swipe / data-no-swipe part. */
const NO_SWIPE = 'input,textarea,select,canvas,video,.no-swipe,[data-no-swipe],.touch-none:not([data-testid="window-band"])';

function FullWindow({ open, onOpenChange, title, description, footer, children, className, bare }: {
  open: boolean;
  bare?: boolean;
  onOpenChange: (open: boolean) => void;
  title: React.ReactNode;
  description?: React.ReactNode;
  footer?: React.ReactNode;
  children?: React.ReactNode;
  className?: string;
}) {
  const [drag, setDrag] = React.useState(0);
  const start = React.useRef<{ y: number; t: number } | null>(null);
  const shut = (dy: number, ms: number) => { if (dy > FULL_SWIPE || (dy > 24 && dy / Math.max(1, ms) > FLICK)) onOpenChange(false); };
  const down = (e: React.PointerEvent<HTMLDivElement>) => {
    start.current = { y: e.clientY, t: e.timeStamp };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* no live pointer (a test's event) */ }
  };
  const move = (e: React.PointerEvent<HTMLDivElement>) => { if (start.current != null) setDrag(Math.max(0, e.clientY - start.current.y)); };
  const up = (e: React.PointerEvent<HTMLDivElement>) => {
    if (start.current == null) return;
    const dy = e.clientY - start.current.y, ms = e.timeStamp - start.current.t;
    start.current = null;
    setDrag(0);
    shut(dy, ms);
  };
  // On a phone a swipe down from anywhere in the window closes it too (owner, 2026-12-09: the top band alone was
  // too narrow — "it does not always go"), unless it starts where a swipe has a job of its own (NO_SWIPE) or in a
  // part scrolled down; a sideways move or one up lets it go. Touch events: the page's own scroll never takes it over.
  // the content as it mounts (the Portal draws it after the first render)
  const [el, setEl] = React.useState<HTMLDivElement | null>(null);
  React.useEffect(() => {
    if (!el || !open) return;
    let sw: { x: number; y: number; t: number; on: boolean } | null = null;
    const startT = (e: TouchEvent) => {
      sw = null;
      const t = e.target as HTMLElement;
      if (e.touches.length !== 1 || !t.closest || t.closest('[data-testid="window-band"]') || t.closest(NO_SWIPE)) return;
      for (let n: HTMLElement | null = t; n && n !== el.parentElement; n = n.parentElement) if (n.scrollTop > 0) return;
      sw = { x: e.touches[0].clientX, y: e.touches[0].clientY, t: e.timeStamp, on: false };
    };
    const moveT = (e: TouchEvent) => {
      if (!sw) return;
      const dx = e.touches[0].clientX - sw.x, dy = e.touches[0].clientY - sw.y;
      if (!sw.on) {
        if (dy < -10 || Math.abs(dx) > 24 + Math.max(0, dy)) { sw = null; return; }
        if (dy < 10 || Math.abs(dx) > dy * 1.5) return;
        sw.on = true;
      }
      setDrag(Math.max(0, dy));
      if (e.cancelable) e.preventDefault();
    };
    const endT = (e: TouchEvent) => {
      const s = sw; sw = null;
      if (!s || !s.on) return;
      const y = e.changedTouches[0]?.clientY ?? s.y;
      setDrag(0);
      shut(y - s.y, e.timeStamp - s.t);
    };
    const cancelT = () => { sw = null; setDrag(0); };
    el.addEventListener('touchstart', startT, { passive: true });
    el.addEventListener('touchmove', moveT, { passive: false });
    el.addEventListener('touchend', endT);
    el.addEventListener('touchcancel', cancelT);
    return () => { el.removeEventListener('touchstart', startT); el.removeEventListener('touchmove', moveT); el.removeEventListener('touchend', endT); el.removeEventListener('touchcancel', cancelT); };
  }, [el, open, onOpenChange]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        {/* the ground under it: Radix locks the page's scroll through its overlay (the page behind does not
            scroll, nor bounce on iOS); a tap on it closes nothing (onPointerDownOutside below) */}
        <DialogPrimitive.Overlay data-slot="window-full-ground" className={cn('fixed inset-0 z-50', bare ? 'bg-black/55' : 'bg-background')} />
        <DialogPrimitive.Content
          ref={setEl}
          data-slot="window-full"
          data-testid="window"
          data-kind="full"
          data-bare={bare || undefined}
          // nothing is outside a full window: a tap on what floats over it (the Undo snack, a toast) is not a close
          onPointerDownOutside={e => e.preventDefault()}
          onInteractOutside={e => e.preventDefault()}
          className={cn('fixed inset-0 z-50 flex flex-col overflow-hidden text-ink outline-none', bare ? 'bg-transparent' : 'bg-background', className)}
          style={drag ? { transform: `translateY(${drag}px)` } : undefined}
        >
          <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
          <DialogPrimitive.Description className="sr-only">{description || title}</DialogPrimitive.Description>
          {children}
          {footer && <div className="flex gap-2 p-4 [&>*]:flex-1">{footer}</div>}
          {!bare && <div
            data-testid="window-band"
            aria-hidden
            onPointerDown={down}
            onPointerMove={move}
            onPointerUp={up}
            onPointerCancel={() => { start.current = null; setDrag(0); }}
            className="absolute inset-x-0 top-0 z-10 flex h-[calc(30px+env(safe-area-inset-top,0px))] touch-none items-end justify-center"
          >
            <div className="mb-1.5 h-1 w-10 rounded-sm bg-white/40" />
          </div>}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

export function Window({ open, onOpenChange, title, description, footer, children, className, wide, full, bare }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: React.ReactNode;
  description?: React.ReactNode;
  /** the window's one primary button (and at most one secondary) */
  footer?: React.ReactNode;
  children?: React.ReactNode;
  className?: string;
  wide?: boolean;
  /** the whole screen, on a phone and a computer (the scanner) */
  full?: boolean;
  /** with `full`: the full window not drawn, only its content over the dimmed page (the scanner's first menu) */
  bare?: boolean;
}) {
  const phone = useIsPhone();
  if (full) return <FullWindow open={open} onOpenChange={onOpenChange} bare={bare} title={title} description={description} footer={footer} className={className}>{children}</FullWindow>;
  if (phone) {
    return (
      <Drawer open={open} onOpenChange={onOpenChange} closeThreshold={0.15}>
        <DrawerContent className={className} data-testid="window" data-kind="sheet">
          <DrawerHeader>
            <DrawerTitle>{title}</DrawerTitle>
            {description ? <DrawerDescription>{description}</DrawerDescription> : <DrawerDescription className="sr-only">{title}</DrawerDescription>}
          </DrawerHeader>
          {children}
          {footer && <DrawerFooter>{footer}</DrawerFooter>}
        </DrawerContent>
      </Drawer>
    );
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={cn(wide && 'w-[min(680px,calc(100%-32px))]', className)} data-testid="window" data-kind="dialog" data-wide={wide || undefined}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description ? <DialogDescription>{description}</DialogDescription> : <DialogDescription className="sr-only">{title}</DialogDescription>}
        </DialogHeader>
        {children}
        {footer && <DialogFooter>{footer}</DialogFooter>}
      </DialogContent>
    </Dialog>
  );
}
