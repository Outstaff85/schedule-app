// The Form 101 choices' and scan fields' names in the picked language (owner, 2026-12-08): worker.ts keeps the English
// names; these two put them through tr(), kept apart so worker.ts imports nothing of React.
import { tr } from '@/lib/i18n';
import { choiceKey, scanLabelKey } from './worker';

/** A choice's name in the picked language: '' when the key has none. */
export const choiceName = (map: Record<string, string>, key?: string) => { const k = choiceKey(map, key); return k ? tr(k) : ''; };
/** A scan field's label in the picked language (for a passport its own). */
export const scanLabel = (key: string, docType?: string) => tr(scanLabelKey(key, docType));
