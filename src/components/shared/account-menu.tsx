// AccountMenu: the account at the top right (header variant C, the old pages'
// .acct / toggleAccountMenu): one round button with the login's first letter
// (and its name on a computer); inside, the name and role on top, then the
// page's items, the theme switch (ThemeSwitch: Dark / Light; left out with
// `theme={false}` where the page puts it in its title bar; `theme="phone"` —
// the manager app: beside the bell on a computer, here only on a phone,
// owner 2026-12-10) and
// Sign out last, in red. Built on the Dropdown Menu.
import * as React from 'react';
import { IconChevronDown, IconLogout } from '@tabler/icons-react';
import { tr } from '@/lib/i18n';
import { ThemeSwitch } from '@/components/shared/theme-switch';
import type { ThemeChoice } from '@/lib/theme';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';

export function AccountMenu({ name, firm, sub, onSignOut, onThemeSave, theme = true, children }: {
  name: string;
  /** the firm after the name on the button (the manager app: "owner1 · Firm One") */
  firm?: string;
  /** the role or the firm under the name */
  sub?: string;
  onSignOut: () => void;
  /** keeps the theme on the signed-in user's account (updateMyTheme) */
  onThemeSave?: (c: ThemeChoice) => void;
  /** false: no theme switch in the menu (the page shows it elsewhere); 'phone': only on a phone (≤ 700px — the page
   * shows it in its title bar on a computer, where there is room) */
  theme?: boolean | 'phone';
  /** more items (DropdownMenuItem) before Sign out */
  children?: React.ReactNode;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" data-testid="account-btn" aria-label={name}
          className="flex h-9 max-w-[240px] shrink-0 items-center gap-2 rounded-full border border-glass-edge bg-glass pl-1 pr-2.5 text-[13px] font-semibold max-[500px]:px-1">
          <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-full text-xs font-bold uppercase text-[#fff]"
            style={{ background: 'linear-gradient(135deg, var(--uline-1), var(--uline-2))' }}>{(name.trim()[0] || '?')}</span>
          <span className="truncate max-[500px]:hidden">{name}{firm && <span className="font-medium text-ink-2"> · {firm}</span>}</span>
          <IconChevronDown className="size-3.5 text-ink-2 max-[500px]:hidden" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[230px]" data-testid="account-menu">
        <DropdownMenuLabel className="grid !normal-case !tracking-normal">
          <b className="truncate text-[13px] text-ink">{name}</b>
          {sub && <span className="truncate text-[11px] font-normal text-ink-2">{sub}</span>}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {children}
        {theme && <div className={theme === 'phone' ? 'min-[701px]:hidden' : undefined} data-testid="account-theme-wrap">
          <div className="flex justify-center px-1 pb-1.5 pt-1" data-testid="account-theme">
            <ThemeSwitch onSave={onThemeSave} />
          </div>
          <DropdownMenuSeparator />
        </div>}
        <DropdownMenuItem destructive onSelect={onSignOut}><IconLogout />{tr('Sign out')}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
