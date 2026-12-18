// Translations of the manager app (docs/translations.md; from schedule-manager.html).
// Every UI text in the code is English. tr('Total Pay') returns it in the
// language picked with the Language button, from i18n/<lang>.json (English
// text → translation); a text the dictionary lacks shows in English. {name}
// placeholders take params: tr(text, {n: 3}). The page's own markup
// (data-i18n…) and the Language button stay the page's (applyI18n,
// setLanguage). The new pages' copy is src/lib/i18n.tsx.

export const I18N_LANGS: Record<string, string> = {en: 'English', he: 'עברית', ru: 'Русский'};
let dict: Record<string, string> = {}, lang = 'en';
/** the language and its loaded dictionary (the React pieces adopt them, ManagerBridge.lang / dict) */
export const currentLang = (): string => lang;
export const currentDict = (): Record<string, string> => dict;

export function tr(s: string, params?: Record<string, unknown>): string {
  let out = (lang !== 'en' && dict[s]) || s;
  if (params) out = out.replace(/\{(\w+)\}/g, (m, k) => params[k] != null ? String(params[k]) : m);
  return out;
}
// The date locale for month and weekday names on screen (numeric dates stay dd/mm/yyyy).
export function uiLocale(): string { return ({he: 'he-IL', ru: 'ru-RU'} as Record<string, string>)[lang] || 'en-GB'; }
// This device's language (localStorage.uiLang, shared by the pages): English by default.
export function storedLanguage(): string { try { const l = localStorage.getItem('uiLang'); return l && I18N_LANGS[l] ? l : 'en'; } catch { return 'en'; } }

// A newer dictionary arrived after the cached one was shown: the page redraws.
let onNewer: (() => void) | null = null;
export function onNewerDictionary(fn: () => void): void { onNewer = fn; }

// Each loadI18n call takes a number; only the last call's answers are taken,
// so a slow file of an earlier choice never overrides a newer one (the same
// rule as loadLanguage in src/lib/i18n.tsx).
let loadSeq = 0;

// Loads a language's dictionary: from this device's copy at once when there
// is one (no wait at startup), refreshed from i18n/<lang>.json; a newer file
// calls the onNewerDictionary handler. English needs no file. The document's
// lang attribute follows. Only the last call's file is applied.
export async function loadI18n(want: string): Promise<void> {
  const my = ++loadSeq;
  const set = (l: string, d: Record<string, string> | null) => { lang = l; dict = d || {}; document.documentElement.lang = l; };
  if (!I18N_LANGS[want] || want === 'en') { set('en', {}); return; }
  // this device's copy is the file's own text: compared as text, written only when the file changed
  let raw: string | null = null, cached: Record<string, string> | null = null;
  try { raw = localStorage.getItem('i18n_' + want); cached = JSON.parse(raw || 'null'); } catch { /* none */ }
  if (cached) set(want, cached);
  const fresh = fetch('i18n/' + want + '.json', {cache: 'no-cache'}).then(r => r.ok ? r.text() : null).then(text => {
    if (text == null) return false;
    if (cached && text === raw) return false;  // the same file: nothing parsed, nothing written
    const d = JSON.parse(text);
    if (!d || typeof d !== 'object') return false;
    const changed = JSON.stringify(d) !== JSON.stringify(cached);
    try { localStorage.setItem('i18n_' + want, text); } catch { /* full */ }
    if (my === loadSeq) set(want, d);
    return changed;
  }).catch(() => false);
  if (cached) { fresh.then(ch => { if (ch && my === loadSeq && onNewer) onNewer(); }); return; }
  await fresh;
}
