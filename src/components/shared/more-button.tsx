// MoreButton: the one ⋮ of the site (owner, 2026-12-09: "everywhere, the same as on a plate") — a bare ⋮, no
// border or fill of its own; under the mouse, and while its menu is open, a faint glass square and the flowing
// line under it (og.css .og-kb). It is the trigger of a DropdownMenu, whose glass opens with its tail at the ⋮.
import * as React from 'react';
import { IconDotsVertical } from '@tabler/icons-react';
import { tr } from '@/lib/i18n';
import { cn } from '@/lib/utils';

export const MoreButton = React.forwardRef<HTMLButtonElement, React.ComponentProps<'button'>>(function MoreButton({ className, ...props }, ref) {
  return (
    <button ref={ref} type="button" aria-label={tr('More')} title={tr('More')} {...props}
      className={cn('og-kb grid shrink-0 place-items-center', className)}>
      <IconDotsVertical className="size-[18px]" />
    </button>
  );
});
