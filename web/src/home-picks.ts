export function randomSeed(): number {
  return (Math.floor(Math.random() * 0xffffffff) >>> 0) || 1;
}

export function hashUnit(seed: number, key: string): number {
  let h = (seed ^ 0x811c9dc5) >>> 0;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return Math.max((h >>> 0) / 4294967296, 1e-12);
}

export function weightedSample<T>(
  items: T[],
  count: number,
  keyOf: (item: T) => string,
  weightOf: (item: T) => number,
  seed: number,
): T[] {
  if (items.length <= count) return [...items];
  return items
    .map(item => ({
      item,
      score: Math.pow(hashUnit(seed, keyOf(item)), 1 / Math.max(weightOf(item), 1e-3)),
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, count)
    .map(entry => entry.item);
}

export function weightedDiverseSample<T>(
  items: T[],
  count: number,
  keyOf: (item: T) => string,
  groupOf: (item: T) => string,
  weightOf: (item: T) => number,
  seed: number,
): T[] {
  if (items.length <= count) return [...items];
  const ranked = items
    .map(item => ({
      item,
      group: groupOf(item),
      score: Math.pow(hashUnit(seed, keyOf(item)), 1 / Math.max(weightOf(item), 1e-3)),
    }))
    .sort((a, b) => b.score - a.score);
  const picked: T[] = [];
  const overflow: T[] = [];
  const seen = new Set<string>();
  for (const entry of ranked) {
    if (entry.group && seen.has(entry.group)) {
      overflow.push(entry.item);
      continue;
    }
    if (entry.group) seen.add(entry.group);
    picked.push(entry.item);
    if (picked.length >= count) return picked;
  }
  for (const item of overflow) {
    picked.push(item);
    if (picked.length >= count) break;
  }
  return picked;
}

export function nextDistinctSeed(prevIds: string[], computeIds: (seed: number) => string[], currentSeed: number): number {
  const prev = new Set(prevIds);
  let candidate = randomSeed();
  for (let attempt = 0; attempt < 6; attempt++) {
    if (candidate === currentSeed) candidate = ((candidate + 0x9e3779b9) >>> 0) || 1;
    const next = computeIds(candidate);
    if (next.length !== prev.size || next.some(id => !prev.has(id))) return candidate;
    candidate = ((candidate + 0x9e3779b9 + attempt * 97) >>> 0) || 1;
  }
  return candidate;
}

export function shuffleItems<T>(items: T[]): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}
