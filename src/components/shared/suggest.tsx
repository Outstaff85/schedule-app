// Suggest: a text field's suggestions in a glass list under it, while the field stays free text (the address's
// city and street, docs/components.md). It wraps the field (an <input> anywhere inside it) and asks `get` for the
// suggestions of what is typed; a tap or Enter on one gives it to `onPick`. Up / Down move, Escape closes. The field
// keeps its own value, register and scan marks: nothing here writes to it but `onPick`.
import * as React from 'react';
import { cn } from '@/lib/utils';

// at most this many drawn at once (a city's whole list is ~1300; typing narrows it)
const LIMIT = 400;

export function Suggest({ get, onPick, children, className, testId }: {
  get: (q: string) => Promise<string[]>;
  onPick: (v: string) => void;
  children: React.ReactNode;
  className?: string;
  testId?: string;
}) {
  const [items, setItems] = React.useState<string[]>([]);
  const [open, setOpen] = React.useState(false);
  const [at, setAt] = React.useState(-1);
  const seq = React.useRef(0);
  const ask = (q: string) => {
    const n = ++seq.current;
    void get(q).then(list => { if (n !== seq.current) return; setItems(list); setAt(-1); setOpen(list.length > 0); }).catch(() => {});
  };
  const pick = (v: string) => { seq.current++; setOpen(false); setItems([]); onPick(v); };
  const isInput = (t: EventTarget) => t instanceof HTMLInputElement;
  return (
    <div className={cn('relative', className)} data-testid={testId}
      onInputCapture={e => { if (isInput(e.target)) ask((e.target as HTMLInputElement).value); }}
      onFocusCapture={e => { if (isInput(e.target)) ask((e.target as HTMLInputElement).value); }}
      // a tap on the field already focused (the list closed by a pick or Escape) opens it again
      onPointerDownCapture={e => { if (isInput(e.target) && !open && document.activeElement === e.target) ask((e.target as HTMLInputElement).value); }}
      onBlurCapture={() => { seq.current++; setTimeout(() => setOpen(false), 150); }}
      onKeyDownCapture={e => {
        if (!open || !items.length) return;
        if (e.key === 'ArrowDown') { e.preventDefault(); setAt(i => (i + 1) % items.length); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); setAt(i => (i <= 0 ? items.length - 1 : i - 1)); }
        else if (e.key === 'Enter' && at >= 0) { e.preventDefault(); pick(items[at]); }
        else if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); }
      }}>
      {children}
      {open && (
        <ul role="listbox" data-slot="suggest-list"
          className="og-glass-menu absolute inset-x-0 top-full z-50 mt-1 max-h-64 min-w-48 overflow-y-auto p-1">
          {items.slice(0, LIMIT).map((v, i) => (
            <li key={v} role="option" aria-selected={i === at} dir="auto" data-value={v}
              className={cn('cursor-pointer truncate rounded-md px-2.5 py-2 text-sm hover:bg-white/10', i === at && 'bg-white/10')}
              onPointerDown={e => { e.preventDefault(); pick(v); }}>
              {v}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
