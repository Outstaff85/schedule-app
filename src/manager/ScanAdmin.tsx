// Admin → Scanner (docs/hf-plan.md → Admin → Scanner; a super-admin's): where each of the
// scanner's own models stands — the examples collected for it, the versions in the lab and on
// the site (Hugging Face) —, how the document type model is used (Off / Shadow: it reads beside
// Haiku, only compared / Mixed: a page it is sure of needs no Haiku), the shadow's figures, the
// passport zone reader's figures in shadow (H8b: right on how many saved passports, against the AI), and
// which firms' full documents are collected for the field reader model (on unless turned off), the real documents
// collected by kind (visas, foreign and Israeli passports, ID card front and back, ספח — in all and since the last
// training), and the
// automatic training cycle on the owner's PC: its last cycles (docs/scan-training.md → The automatic cycle → Reports).
// The figures and the settings come from scan_feedback (src/scan/server.ts).
import * as React from 'react';
import { IconBook, IconCreditCard, IconExternalLink, IconFileText, IconId, IconLicense, IconWorld } from '@tabler/icons-react';
import { tr } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { CheckGrid, CheckTile } from '@/components/ui/checkbox';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Skeleton } from '@/components/ui/skeleton';
import { Figures, Section } from '@/components/shared/section';
import { PagedList } from '@/components/shared/paged-list';
import { Plate } from '@/components/shared/plate';
import { SelectBar, SelectHead, useSelection } from '@/components/shared/select-mode';
import { undoDelete } from '@/components/shared/undo';
import { deleteLoopReports, scanSettings, trainingStats, type DoctypeMode, type LoopReport, type ScanSettings, type TrainingStats } from '@/scan/server';
import { LOOP_MODELS, loopModelName, loopReason, loopStateName } from './logic/scanloop';
import { shortWhen } from './adminlogs';
import type { AdminSnapshot, ManagerBridge } from './bridge';

const RETRAIN_AT = 20, DOCTYPE_AT = 20; // functions/feedback.py RETRAIN_AT, DOCTYPE_AT
const DOCTYPES = ['id_front', 'id_back', 'sefach', 'passport', 'contract'] as const;
const HF_MODELS = 'https://huggingface.co/OutStaff/scanner-models';
/** The real documents by kind (functions/feedback.py REAL_KINDS), as Admin → Scanner names them, each with its icon. */
const REAL_KINDS: [string, string, typeof IconId][] = [['visa', 'Visas', IconLicense], ['passport_foreign', 'Foreign passports', IconWorld],
  ['passport_isr', 'Israeli passports', IconBook], ['id_front', 'ID cards (front)', IconId], ['id_back', 'ID cards (back)', IconCreditCard],
  ['sefach', 'Appendices (ספח)', IconFileText]];

async function versionOf(path: string): Promise<string> {
  try { const r = await fetch(path, { cache: 'no-cache' }); return r.ok ? String((await r.json()).version || '—') : '—'; } catch { return '—'; }
}
const pct = (a: number, b: number) => (b ? Math.round((100 * a) / b) + '%' : '—');

export function ScanAdmin({ snap, api }: { snap: AdminSnapshot; api: ManagerBridge }) {
  const [stats, setStats] = React.useState<TrainingStats | null>(null);
  /** a training's real documents (functions/feedback.py REAL_NEEDED, given with the stats) */
  const need = stats?.realNeeded || 30;
  const [set, setSet] = React.useState<ScanSettings | null>(null);
  const [versions, setVersions] = React.useState<{ lab: string; site: string } | null>(null);
  const [err, setErr] = React.useState('');
  React.useEffect(() => {
    void api.loadFirms();
    void trainingStats().then(setStats);
    scanSettings().then(setSet, e => setErr(String(e?.message || e)));
    void Promise.all([versionOf('/scan-lab/models.json'), versionOf('/scan/models.json')]).then(([lab, site]) => setVersions({ lab, site }));
  }, [api]);
  const change = async (c: Parameters<typeof scanSettings>[0]) => {
    try { setSet(await scanSettings(c)); api.toast(tr('Saved')); } catch (e: any) { api.toast(tr(String(e?.message || 'Save failed'))); }
  };
  const s = stats?.stats || {};
  const docs = stats?.doctypes || {};
  const docMin = Math.min(...DOCTYPES.map(k => Number(docs[k] || 0)));
  const shadowPages = Number(s.shadowPages || 0);
  const mrzPassports = Number(s.mrzShadowPassports || 0);
  const heCards = Number(s.heShadowCards || 0);
  const firms = (snap.firms || []).map(f => ({ id: f.tenantId, name: f.companyName || f.tenantId }));
  for (const id of Object.keys(set?.collect || {})) if (!firms.some(f => f.id === id)) firms.push({ id, name: id });

  return (
    <div data-testid="scan-admin">
      {!stats ? <Skeleton className="mb-3 h-[66px] rounded-[14px]" /> : (
        <Figures strip items={[
          { key: 'attempts', label: tr('New scans'), value: `${stats.attemptsSince ?? 0}/${stats.attemptsAt ?? 15}`, color: stats.attemptsDue ? 'var(--ok)' : undefined },
          { key: 'edges', label: tr('Edges'), value: `${stats.edgesSince}/${RETRAIN_AT}`, color: stats.due ? 'var(--ok)' : undefined },
          { key: 'doctype', label: tr('Types'), value: `${Number.isFinite(docMin) ? docMin : 0}/${DOCTYPE_AT}`, color: stats.doctypesDue ? 'var(--ok)' : undefined },
          { key: 'docs', label: tr('Documents'), value: Number(s.documents || 0) },
          { key: 'fixed', label: tr('Fields'), value: Number(s.fieldsCorrected || 0) },
        ]} />
      )}

      <Section label={tr('Models')} panel>
        <div className="grid gap-1 text-sm" data-testid="scan-admin-versions">
          <span>{tr('Version in the lab: {0}', { 0: versions?.lab || '…' })}</span>
          <span>{tr('Version on the site: {0}', { 0: versions?.site || '…' })}</span>
          <a className="inline-flex items-center gap-1 text-[var(--accent)]" href={HF_MODELS} target="_blank" rel="noopener">
            {tr('Every version on Hugging Face')} <IconExternalLink className="size-3.5" />
          </a>
          <span className="text-muted-foreground">{tr('Training runs on the PC: /scan-train, when the bell says it is due.')}</span>
        </div>
      </Section>

      <Section label={tr('Real documents collected')} panel>
        {/* owner, 2026-12-18 (design B of six): per kind a bar of the new documents since the last training, up to the
            number a training needs (REAL_NEEDED), green once reached */}
        <p className="mb-3 text-sm text-muted-foreground">{tr('New since the last training, out of the {0} a training needs', { 0: need })}</p>
        {!stats ? <Skeleton className="h-24 w-full" /> : (
          <div className="grid gap-3.5" data-testid="scan-real">
            {REAL_KINDS.map(([k, label, Icon]) => {
              const n = stats.realDocs?.[k] || { all: 0, since: 0 }, full = n.since >= need;
              return <div key={k} className="grid grid-cols-[24px_minmax(0,1fr)_auto] items-center gap-2.5" data-kind={k} data-all={n.all} data-since={n.since}>
                <Icon className="size-[22px] text-muted-foreground" aria-hidden />
                <div className="grid gap-1.5">
                  <span className="text-sm">{tr(label)}</span>
                  <div className="h-2 overflow-hidden rounded-full bg-white/10" role="progressbar" aria-label={tr(label)} aria-valuemin={0} aria-valuemax={need} aria-valuenow={Math.min(n.since, need)}>
                    <div data-testid="scan-real-bar" className={cn('h-full rounded-full', full ? 'bg-ok' : 'bg-[var(--cyan-text)]')} style={{ width: Math.min(100, (100 * n.since) / need) + '%' }} />
                  </div>
                </div>
                <span data-testid="scan-real-n" className="font-mono text-sm">{n.since}/{need}</span>
              </div>;
            })}
          </div>
        )}
      </Section>

      <AutoTraining history={stats ? stats.loop?.history || [] : null} locale={snap.locale} />

      <Section label={tr('Document type model')} panel>
        <p className="mb-2 text-sm text-muted-foreground">{tr('Off: Haiku gives every page its type. Shadow: the model reads beside Haiku and is only compared. Mixed: a page the model is sure of needs no Haiku.')}</p>
        {!set ? <Skeleton className="h-9 w-64" /> : (
          <ToggleGroup type="single" value={set.doctypeMode} onValueChange={v => { if (v && v !== set.doctypeMode) void change({ doctypeMode: v as DoctypeMode }); }} className="w-auto" data-testid="scan-doctype-mode">
            <ToggleGroupItem value="off" data-v="off" className="flex-none">{tr('Off')}</ToggleGroupItem>
            <ToggleGroupItem value="shadow" data-v="shadow" className="flex-none">{tr('Shadow')}</ToggleGroupItem>
            <ToggleGroupItem value="mixed" data-v="mixed" className="flex-none">{tr('Mixed')}</ToggleGroupItem>
          </ToggleGroup>
        )}
        <p className="mt-2 text-sm" data-testid="scan-shadow">
          {shadowPages
            ? tr('In shadow: {0} pages — the model right on {1}, Haiku on {2}', { 0: shadowPages, 1: pct(Number(s.shadowModelRight || 0), shadowPages), 2: pct(Number(s.shadowHaikuRight || 0), shadowPages) })
            : tr('No page read in shadow yet (the model reads once a version has one).')}
        </p>
      </Section>

      <Section label={tr('Passport zone reader')} panel>
        <p className="mb-2 text-sm text-muted-foreground">{tr('The firm\'s own small model reads the two lines at the bottom of a passport beside the AI, only compared: on each saved passport, did it get the number, the dates and the sex the user kept?')}</p>
        <p className="text-sm" data-testid="scan-mrz">
          {mrzPassports
            ? tr('In shadow: {0} passports — the reader right on {1}, the AI on {2}', { 0: mrzPassports, 1: pct(Number(s.mrzShadowRight || 0), mrzPassports), 2: pct(Number(s.mrzAiRight || 0), mrzPassports) })
            : tr('No passport read in shadow yet (the reader reads once a version has one).')}
        </p>
      </Section>

      <Section label={tr('Hebrew field reader')} panel>
        <p className="mb-2 text-sm text-muted-foreground">{tr('The firm\'s own small model reads an Israeli ID card\'s names, ID number and dates beside the AI, only compared: on each saved ID card, did it get the fields the user kept?')}</p>
        <p className="text-sm" data-testid="scan-he">
          {heCards
            ? tr('In shadow: {0} ID cards — the reader right on {1}, the AI on {2}', { 0: heCards, 1: pct(Number(s.heShadowRight || 0), heCards), 2: pct(Number(s.heAiRight || 0), heCards) })
            : tr('No ID card read in shadow yet (the reader reads once a version has one).')}
        </p>
      </Section>

      <Section label={tr('Full documents for the field reader model')} panel>
        <p className="mb-2 text-sm text-muted-foreground">{tr('After a scan, the saved worker window sends the document and the fields saved. On for every firm unless turned off here.')}</p>
        {err && <p className="text-sm text-bad">{tr(err)}</p>}
        {!set ? <Skeleton className="h-12 w-full" /> : (
          <CheckGrid data-testid="scan-collect">
            {firms.map(f => (
              <CheckTile key={f.id} label={f.name} data-firm={f.id} checked={set.collect[f.id] !== false}
                onCheckedChange={v => void change({ collect: { [f.id]: v === true } })} />
            ))}
          </CheckGrid>
        )}
      </Section>
    </div>
  );
}

// The automatic training cycle (docs/scan-training.md → The automatic cycle): the last cycles the owner's PC reported,
// newest first — the date, the state, the version and its pull request, each model's verdict, and why.
const LOOP_COLOR: Record<string, string> = { published: 'var(--ok)', rejected: 'var(--warn)', failed: 'var(--bad)', ready: 'var(--ok)', 'waiting-golden': 'var(--accent)', running: 'var(--accent)', paused: 'var(--neutral)', 'not-due': 'var(--neutral)' };

function AutoTraining({ history, locale }: { history: LoopReport[] | null; locale: string }) {
  // reports deleted here and still inside their Undo time: left out (owner, 2026-12-09: the reports can be deleted)
  const [hidden, setHidden] = React.useState<Set<string>>(new Set());
  const [gone, setGone] = React.useState<Set<string>>(new Set());
  const shown = React.useMemo(() => (history || []).filter(r => !hidden.has(r.id) && !gone.has(r.id)), [history, hidden, gone]);
  const ids = React.useMemo(() => shown.map(r => r.id), [shown]);
  const sel = useSelection(ids);
  const remove = (which: string[]) => {
    which = which.filter(id => ids.includes(id));
    if (!which.length) return;
    const flip = (on: boolean) => setHidden(h => { const n = new Set(h); which.forEach(id => (on ? n.add(id) : n.delete(id))); return n; });
    flip(true);
    sel.end();
    undoDelete(which.length === 1 ? tr('Report deleted') : tr('{0} reports deleted', { 0: which.length }),
      () => { void deleteLoopReports(which).then(() => setGone(g => new Set([...g, ...which])), () => flip(false)); },
      () => flip(false));
  };
  return (
    <Section label={tr('Automatic training')} count={shown.length || undefined} panel data-testid="scan-loop"
      tools={ids.length > 0 ? <SelectHead sel={sel} testid="scan-loop-select" /> : undefined}>
      <p className="mb-2 text-sm text-muted-foreground">{tr('The PC trains by itself once a week, on Saturday night from 01:00, when a model is due. When every exam says a model is not worse anywhere and better somewhere, it waits for your word; then the lab gets it as a pull request to merge. The site is never changed by it.')}</p>
      {!history ? <Skeleton className="h-12 w-full" /> : (
        <PagedList items={shown} empty={<p className="text-sm text-muted-foreground" data-testid="scan-loop-empty">{tr('No cycle reported yet.')}</p>} render={r => {
          const verdicts = LOOP_MODELS.filter(m => r.models[m]?.trained).map(m => loopModelName(m) + ': ' + (r.models[m]?.verdict === 'yes' ? tr('better') : r.models[m]?.verdict === 'no' ? tr('not better') : '—'));
          const reason = loopReason(r);
          // one compact line under the title, cut with … (the whole text in its tooltip); the text is not selected by a tap
          const line = [verdicts.join(' · '), reason].filter(Boolean).join(' — ');
          return (
            <Plate key={r.id} data-testid="scan-loop-row" data-state={r.state} size="sm" className="mb-1 select-none" color={LOOP_COLOR[r.state] || 'var(--neutral)'}
              title={<span><span className="font-mono font-normal text-ink-3">{shortWhen(r.startedAt || undefined, locale)}</span> · {loopStateName(r.state)}{r.version ? <span className="font-normal text-ink-3"> · {r.version}</span> : null}</span>}
              sub={line ? <span className="block truncate" title={line} data-testid="scan-loop-reason">{line}</span> : undefined}
              right={r.prUrl ? <a className="inline-flex items-center gap-1 text-sm text-[var(--accent)]" href={r.prUrl} target="_blank" rel="noopener" data-testid="scan-loop-pr">
                {tr('PR')} <IconExternalLink className="size-3.5" /></a> : undefined}
              onDelete={() => remove([r.id])}
              selecting={sel.on} selected={sel.picked.has(r.id)} onToggle={() => sel.toggle(r.id)} />
          );
        }} />
      )}
      <SelectBar sel={sel} onDelete={remove} />
    </Section>
  );
}
