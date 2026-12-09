// The HR tab (docs/hr.md → Who does what): the firm's HR logins, for the owner
// and a super-admin working in a firm (tabAllowed, logic/access.ts) — the same
// logins as Admin → Users, only role 'hr': figures on top (HR logins, workers
// with an HR, without one), a plate per HR (Users.tsx UserPlate: its login and
// phone, template, its workers, "sees all workers"), a tap opens the user
// window (its workers, Unassign, Add workers), ⋮ / swipe Delete through the
// Undo snack, Select, and New HR — the user window started on an HR template.
// Drawn into #hrRoot through window.ManagerIsland (renderHrPage()); the logins
// are read afresh each time the tab opens (switchTab → prefetchAdminUsers).
import * as React from 'react';
import { IconPlus, IconUserShield } from '@tabler/icons-react';
import { tr } from '@/lib/i18n';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Empty, EmptyContent, EmptyDescription, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Figures, Section } from '@/components/shared/section';
import { PagedList } from '@/components/shared/paged-list';
import { SelectBar, SelectHead, useSelection } from '@/components/shared/select-mode';
import type { HrSnapshot, ManagerBridge } from './bridge';
import { useTapOpen } from './Clients';
import { deleteLater, hiddenCount, shownUsers, UserPlate } from './Users';
import { loadTemplates, useTemplates } from './templates';
import type { UserRow } from './users-core';

export function HrPane({ snap, api }: { snap: HrSnapshot; api: ManagerBridge }) {
  React.useEffect(() => { void loadTemplates(api.adminCall); }, [api]);
  const tpls = useTemplates();
  const users = React.useMemo(() => shownUsers(snap.users || []), [snap.users, hiddenCount()]); // eslint-disable-line react-hooks/exhaustive-deps
  const ids = React.useMemo(() => users.map(u => u.id), [users]);
  const sel = useSelection(ids);
  const tap = useTapOpen(id => api.openUserWindow(id));
  const newHr = () => api.openUserWindow(null, { role: 'hr' });

  if (snap.users === null) {
    if (snap.usersError) return <p className="text-[13px] text-bad" data-testid="hr-error">{tr(snap.usersError)}</p>;
    return <div className="grid gap-2" aria-busy="true" data-testid="hr-loading">{[0, 1, 2].map(i => <Skeleton key={i} className="h-[62px]" />)}</div>;
  }
  const remove = (which: string[]) => {
    which = which.filter(id => ids.includes(id));
    if (!which.length) return;
    deleteLater(which, which.length === 1 ? (users.find(u => u.id === which[0])?.username || '') : tr('{0} users', { 0: which.length }), api);
  };
  const hrIds = new Set(users.map(u => u.id));
  const withHr = snap.team.filter(w => w.hrId && hrIds.has(w.hrId)).length;
  const row = (u: UserRow) => <UserPlate key={u.id} u={u} ctx={snap} templates={tpls.list} tap={tap} sel={sel} api={api} />;
  return (
    <div data-testid="hr">
      <Figures items={[
        { key: 'hr', label: tr('HR logins'), value: users.length, color: 'var(--uline-1)' },
        { key: 'with', label: tr('Workers with an HR'), value: withHr },
        { key: 'without', label: tr('Workers without an HR'), value: snap.team.length - withHr },
      ]} />
      {users.length ? (
        <Section label={<span className="inline-flex items-center gap-1.5"><IconUserShield className="size-4" />{tr('HR logins')}</span>} count={users.length}
          tools={<><Button variant="primary" size="sm" className="og-new" data-testid="hr-new" onClick={newHr}><IconPlus className="size-4" />{tr('New HR')}</Button><SelectHead sel={sel} testid="hr-select" className="ml-0" /></>}>
          <PagedList items={users} columns render={row} />
        </Section>
      ) : (
        <Empty data-testid="hr-empty" className="mx-auto max-w-md">
          <EmptyMedia><IconUserShield /></EmptyMedia>
          <EmptyTitle>{tr('No HR logins yet')}</EmptyTitle>
          <EmptyDescription>{tr('An HR login looks after the workers you assign to it: their records, hours and documents.')}</EmptyDescription>
          <EmptyContent><Button variant="primary" className="og-new" data-testid="hr-new" onClick={newHr}><IconPlus />{tr('New HR')}</Button></EmptyContent>
        </Empty>
      )}
      <SelectBar sel={sel} onDelete={remove} />
    </div>
  );
}
