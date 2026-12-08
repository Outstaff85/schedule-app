// Israel's localities and streets for the address suggestions (docs/workers.md → Address suggestions): the
// official list of data.gov.il, kept in /addresses/ (scripts/addresses/build.py). The cities are loaded once, a
// locality's streets only when it is picked (one shard of SHARDS); every load is kept for the page's life.

export const SHARDS = 32;   // scripts/addresses/build.py SHARDS: the same number
export const SHOWN = 8;     // suggestions shown at once

let citiesLoad: Promise<[number, string][]> | null = null;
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

function cities(): Promise<[number, string][]> {
  if (!citiesLoad) citiesLoad = getJson<[number, string][]>('/addresses/cities.json', []).then(c => { if (!c.length) citiesLoad = null; return c; });
  return citiesLoad;
}

/** The localities that match what is typed. */
export async function suggestCities(q: string): Promise<string[]> {
  return match((await cities()).map(c => c[1]), q);
}

/** The streets of the locality named city (as typed or picked) that match what is typed; none for an unknown city. */
export async function suggestStreets(city: string, q: string): Promise<string[]> {
  const k = norm(city);
  if (!k) return [];
  const hit = (await cities()).find(c => norm(c[1]) === k);
  if (!hit) return [];
  const shard = hit[0] % SHARDS;
  let load = shardLoads.get(shard);
  if (!load) { load = getJson<Record<string, string[]>>(`/addresses/streets-${shard}.json`, {}); shardLoads.set(shard, load); }
  return match((await load)[String(hit[0])] || [], q);
}
