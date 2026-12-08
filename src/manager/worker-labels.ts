// The Form 101 fields' labels and option names (owner, 2026-12-08): their keys are the Hebrew the form prints, so in
// the English and Hebrew UI they stay Hebrew, written right to left; only the Russian UI translates them (i18n/ru.json).
// Kept apart from worker.ts, which imports nothing of React (the plain-Node comparisons in tests/accounting bundle it).
import { currentLanguage, tr } from '@/lib/i18n';

/** True when the Form 101 labels are shown in Hebrew (every language but Russian). */
export const f101Hebrew = () => currentLanguage() !== 'ru';
/** The direction of a Form 101 label: right to left while it is Hebrew. */
export const f101Dir = () => (f101Hebrew() ? 'rtl' : undefined);
/** A Hebrew label or option name in the picked language ('' for none). */
export const f101 = (he?: string) => (he ? tr(he) : '');
/** A choice map's options: the stored key and its shown name. */
export const f101Opts = (map: Record<string, string>) => Object.entries(map).map(([k, l]) => [k, tr(l)] as [string, string]);
