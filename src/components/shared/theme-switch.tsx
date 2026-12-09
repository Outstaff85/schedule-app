// The theme switch (docs/redesign.md → Light theme; src/lib/theme.ts): one
// switch, Dark (the default) ↔ Light (owner 2026-10-27: a switch instead of the
// Dark / Light / System segments); no words (owner, 2026-12-09) — the moon at
// its left, the sun at its right, the knob on the theme in use with its icon;
// a tap on either half sets that side. A
// stored "system" shows the side the device resolves it to. In the account
// menu (AccountMenu shows it above Sign out) and on the sign-in screen; on a
// page without an account (the punch page) ThemeButton — a bare icon beside
// the Language button — opens it in a small window. `onSave` keeps a
// signed-in user's choice on their account.
import * as React from 'react';
import { IconDeviceDesktop, IconMoon, IconSun } from '@tabler/icons-react';
import { tr } from '@/lib/i18n';
import { type ThemeChoice, resolveTheme, useTheme } from '@/lib/theme';
import { Switch as SwitchPrimitive } from 'radix-ui';
import { Window } from '@/components/shared/window';
import { cn } from '@/lib/utils';

export function ThemeSwitch({ onSave, className }: { onSave?: (c: ThemeChoice) => void; className?: string; stacked?: boolean }) {
  const [choice, setTheme] = useTheme();
  const look = resolveTheme(choice), light = look === 'light';
  // the two halves: a tap on the left one sets Dark, on the right one Light (their words for screen readers only)
  const half = (v: 'dark' | 'light', label: string) => (
    <button type="button" data-testid={`theme-${v}`} data-theme-v={v} data-state={look === v ? 'on' : 'off'} aria-label={tr(label)} title={tr(label)}
      className="relative z-10 h-full flex-1 cursor-pointer rounded-full outline-none focus-visible:outline-2 focus-visible:outline-[var(--uline-2)]"
      onClick={() => setTheme(v, onSave)}><span className="sr-only">{tr(label)}</span></button>
  );
  return (
    <div role="group" aria-label={tr('Theme')} data-testid="theme-switch" className={cn('relative inline-flex h-8 w-[68px] shrink-0', className)}>
      {/* the look (owner, 2026-12-09: no words): the moon at the left (Dark), the sun at the right (Light); the knob
          stands on the theme in use and carries its icon */}
      <SwitchPrimitive.Root data-testid="theme-toggle" checked={light} tabIndex={-1} aria-hidden
        className="absolute inset-0 inline-flex items-center rounded-full border border-glass-edge bg-white/10 p-[3px] text-ink-3 transition-colors data-[state=checked]:bg-[rgba(var(--tint),.14)]">
        <IconMoon className="absolute left-[8px] size-[14px]" stroke={2} />
        <IconSun className="absolute right-[8px] size-[14px]" stroke={2} />
        <SwitchPrimitive.Thumb
          className="pointer-events-none relative z-[1] grid size-[24px] place-items-center rounded-full bg-[#fff] text-[#1b2233] shadow-md transition-transform duration-300 ease-[cubic-bezier(.34,1.56,.64,1)] data-[state=checked]:translate-x-[36px] data-[state=unchecked]:translate-x-0">
          {light ? <IconSun className="size-[15px]" stroke={2.2} /> : <IconMoon className="size-[15px]" stroke={2.2} />}
        </SwitchPrimitive.Thumb>
      </SwitchPrimitive.Root>
      {half('dark', 'Dark')}
      {half('light', 'Light')}
    </div>
  );
}

/** A bare icon (like the Language button) that opens the switch in a window. */
export function ThemeButton({ onSave, className }: { onSave?: (c: ThemeChoice) => void; className?: string }) {
  const [choice] = useTheme();
  const [open, setOpen] = React.useState(false);
  const Icon = choice === 'light' ? IconSun : choice === 'system' ? IconDeviceDesktop : IconMoon;
  return (
    <>
      <button type="button" className={cn('gbtn lang-btn', className)} aria-label={tr('Theme')} data-testid="theme-btn" onClick={() => setOpen(true)}>
        <Icon className="size-[23px]" stroke={1.8} />
      </button>
      <Window open={open} onOpenChange={setOpen} title={tr('Theme')}>
        <ThemeSwitch onSave={onSave} />
      </Window>
    </>
  );
}
