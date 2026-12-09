// Israel's localities and streets for the address suggestions (docs/workers.md → Address suggestions): the
// official list of data.gov.il, kept in /addresses/ (scripts/addresses/build.py). The cities are loaded once, a
// locality's streets only when it is picked (one shard of SHARDS); every load is kept for the page's life.

export const SHARDS = 32;   // scripts/addresses/build.py SHARDS: the same number
export const SHOWN = 8;     // suggestions shown at once

export const SHOWN_TYPED = 50;  // a city or street being typed: the list narrowed, scrolled (owner, 2026-12-09)

/** [locality code, Hebrew name, English name ("" when the list has none)] — scripts/addresses/build.py */
type City = [number, string, string?];
let citiesLoad: Promise<City[]> | null = null;
const shardLoads = new Map<number, Promise<Record<string, string[]>>>();

const getJson = async <T,>(url: string, fallback: T): Promise<T> => {
  try { const r = await fetch(url); return r.ok ? ((await r.json()) as T) : fallback; } catch { return fallback; }
};

/** A name as compared: the Hebrew geresh / gershayim and the ASCII quotes made one, dashes and spaces folded. */
export function norm(s: string): string {
  return String(s || '').replace(/[״“”]/g, '"').replace(/[׳‘’`]/g, "'").replace(/[-–—]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** The names that match a query: those starting with it first, then those holding it; at most n. */
export function match(names: string[], q: string, n = SHOWN): string[] {
  const k = norm(q);
  if (!k) return [];
  const first: string[] = [], rest: string[] = [];
  for (const name of names) {
    const v = norm(name);
    if (v === k) continue;   // already typed in full: nothing to suggest
    if (v.startsWith(k) || v.split(' ').some(w => w.startsWith(k))) first.push(name);
    else if (v.includes(k)) rest.push(name);
  }
  const byLen = (a: string, b: string) => a.length - b.length || a.localeCompare(b, 'he');
  return [...first.sort(byLen), ...rest.sort(byLen)].slice(0, n);
}

function cities(): Promise<City[]> {
  if (!citiesLoad) citiesLoad = getJson<City[]>('/addresses/cities.json', []).then(c => { if (!c.length) citiesLoad = null; return c; });
  return citiesLoad;
}

/** The localities that match what is typed — by their Hebrew or English name (owner, 2026-12-09: "Haifa" finds חיפה);
 * always the Hebrew name, as the list and Form 101 write it. Nothing typed: every locality, by name (the list on a tap). */
export async function suggestCities(q: string): Promise<string[]> {
  return matchCities(await cities(), q);
}

/** The cities' match (suggestCities): the Hebrew names by match(); an English name that matches adds its Hebrew one after them. */
export function matchCities(all: City[], q: string, n = SHOWN_TYPED): string[] {
  if (!norm(q)) return all.map(c => c[1]);
  const he = match(all.map(c => c[1]), q, n);
  if (he.length >= n || !/[a-z]/i.test(q)) return he;
  const byEn = new Map(all.filter(c => c[2]).map(c => [c[2] as string, c[1]]));
  const en = match([...byEn.keys()], q, n).map(e => byEn.get(e) as string);
  return [...new Set([...he, ...en])].slice(0, n);
}

/** The streets of the locality named city (its name as the list writes it, or the same up to spaces, dashes and
 * quotes); null for a locality the list does not hold. */
async function streetsOf(city: string): Promise<string[] | null> {
  const k = norm(city);
  if (!k) return null;
  const hit = (await cities()).find(c => norm(c[1]) === k);
  if (!hit) return null;
  const shard = hit[0] % SHARDS;
  let load = shardLoads.get(shard);
  if (!load) { load = getJson<Record<string, string[]>>(`/addresses/streets-${shard}.json`, {}); shardLoads.set(shard, load); }
  return (await load)[String(hit[0])] || [];
}

/** The streets of the locality named city (as typed or picked) that match what is typed; none for an unknown city.
 * Nothing typed: all its streets (the list on a tap). */
export async function suggestStreets(city: string, q: string): Promise<string[]> {
  const all = (await streetsOf(city)) || [];
  return norm(q) ? match(all, q, SHOWN_TYPED) : all;
}

// ---------- a scan's read put into the list's spelling (owner, 2026-12-08: one spelling for every worker) ----------

/** How a read name stands against the list: `list` — written as the list writes it; `same` — the same name up to
 * spaces, dashes and quotes (put in silently); `close` — the one name it most likely is (the read's words begin it,
 * or a letter or two off): put in, to be checked; `none` — not found, kept as read; `unknown` — nothing to check it
 * against (a street of a locality the list does not hold, or no list loaded). */
export type Snap = { value: string; how: 'list' | 'same' | 'close' | 'none' | 'unknown' };

const squash = (s: string) => norm(s).replace(/[\s'"]/g, '');

/** The edit distance of a and b, or more than max (stops early). */
function lev(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let low = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      low = Math.min(low, cur[j]);
    }
    if (low > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

/** A read name against a list of names (Snap). Only one candidate ever counts: two equally near leave it as read. */
export function snapTo(names: string[], read: string): Snap {
  const r = String(read || '').replace(/\s+/g, ' ').trim();
  if (!r) return { value: r, how: 'none' };
  if (names.includes(r)) return { value: r, how: 'list' };
  const n = norm(r), q = squash(r);
  const same = names.filter(x => norm(x) === n || squash(x) === q);
  if (same.length === 1) return { value: same[0], how: 'same' };
  const begun = names.filter(x => norm(x).startsWith(n + ' '));
  if (begun.length === 1) return { value: begun[0], how: 'close' };
  const max = q.length <= 4 ? 0 : q.length <= 7 ? 1 : 2;
  if (max) {
    let best: string[] = [], bd = max + 1;
    for (const x of names) {
      const d = lev(squash(x), q, Math.min(max, bd));
      if (d < bd) { best = [x]; bd = d; } else if (d === bd && d <= max) best.push(x);
    }
    if (bd <= max && best.length === 1) return { value: best[0], how: 'close' };
  }
  return { value: r, how: 'none' };
}

/** A read locality in the list's spelling. */
export async function snapCity(read: string): Promise<Snap> {
  const all = await cities();
  return all.length ? snapTo(all.map(c => c[1]), read) : { value: String(read || '').trim(), how: 'unknown' };
}

/** A read street of the locality city (the list's spelling of it) in the list's spelling; `unknown` when the
 * locality is not in the list. */
export async function snapStreet(city: string, read: string): Promise<Snap> {
  const list = await streetsOf(city);
  return list ? snapTo(list, read) : { value: String(read || '').trim(), how: 'unknown' };
}
