// Runs fn over items with at most `limit` calls in flight at a time; the answers keep the items' order.
// A rejection rejects the whole read (as a one-by-one loop would). saveSchedule's reads of the stored copies
// (src/lib/firestore-backend.ts) go through it; tests/data/punch-cache.test.mjs checks it.
export const READ_PARALLEL = 20;
export async function readAll<T, R>(items: T[], fn: (x: T) => Promise<R>, limit = READ_PARALLEL): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const run = async (): Promise<void> => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, run));
  return out;
}
