/**
 * Near-duplicate removal for corpus records.
 *
 * The same composition reaches a corpus more than once: a letter sent to five
 * recipients, a draft saved beside its redraft and the sent copy, a message
 * quoted back and re-extracted. Each copy weights that one composition again in
 * the fingerprint, so a single letter can speak five times louder than anything
 * else the author wrote.
 *
 * Two guards keep this from eating real writing:
 *
 * - A length floor. Below it, repetition is habit rather than filing: saying
 *   "ok" a hundred times is part of a voice and must survive untouched.
 * - Jaccard rather than containment. Containment (shared runs over the SMALLER
 *   text) is asymmetric, so a short message quoted inside a long one scores
 *   near 1.0 against it — and since the longest copy is the one kept, the short
 *   original is the one deleted. Jaccard only fires when two texts are
 *   substantially the same text.
 */
import { recordYear } from "./text.js";

/** Below this many words, a repeat is a habit, not a filing artifact. */
export const DEDUP_MIN_WORDS = 25;
/** Jaccard overlap of five-word runs above which two texts are one composition. */
export const DEDUP_THRESHOLD = 0.6;
/**
 * Two copies of one composition are close in length. Comparing only texts
 * within this ratio prunes almost every pair before the set arithmetic, which
 * matters because the comparison is quadratic and some records are enormous.
 */
const LENGTH_RATIO = 0.6;

/** Overlapping five-word runs, the unit of comparison. */
export function shingles(text: string): Set<string> {
  // Greek letters participate alongside Latin (the two scripts this engine's
  // sources write): stripping them, like any other script, made a Greek text
  // normalize to no words at all, so identical Greek compositions compared as
  // two empties and every copy survived.
  const w = text
    .toLowerCase()
    .replace(/[^a-z0-9 Ͱ-Ͽἀ-῿]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  const out = new Set<string>();
  for (let i = 0; i + 4 < w.length; i++) out.add(w.slice(i, i + 5).join(" "));
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of b) if (a.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

export interface DedupeResult<T> {
  kept: T[];
  removed: number;
  /** Words carried by the removed copies, for aggregate reporting. */
  removedWords: number;
}

/**
 * Drop repeat copies of a composition, keeping the fullest one.
 *
 * The fullest copy is kept because a redraft is usually the longest of its set,
 * and because keeping the shortest would silently truncate the composition.
 * Order among the kept records is preserved.
 */
export function dropNearDuplicates<T>(
  items: T[],
  textOf: (item: T) => string,
  wordsOf: (item: T) => number,
): DedupeResult<T> {
  const long: number[] = [];
  for (let i = 0; i < items.length; i++) {
    if (wordsOf(items[i]!) >= DEDUP_MIN_WORDS) long.push(i);
  }
  // Longest first, so the copy that survives a group is the fullest one.
  long.sort((a, b) => wordsOf(items[b]!) - wordsOf(items[a]!));

  const shing = new Map<number, Set<string>>();
  const drop = new Set<number>();
  let removedWords = 0;

  for (let a = 0; a < long.length; a++) {
    const i = long[a]!;
    if (drop.has(i)) continue;
    const wi = wordsOf(items[i]!);
    let si = shing.get(i);
    for (let b = a + 1; b < long.length; b++) {
      const j = long[b]!;
      if (drop.has(j)) continue;
      const wj = wordsOf(items[j]!);
      // Sorted by length, so once a candidate is too short every later one is.
      if (wj < wi * LENGTH_RATIO) break;
      if (!si) {
        si = shingles(textOf(items[i]!));
        shing.set(i, si);
      }
      let sj = shing.get(j);
      if (!sj) {
        sj = shingles(textOf(items[j]!));
        shing.set(j, sj);
      }
      if (jaccard(si, sj) > DEDUP_THRESHOLD) {
        drop.add(j);
        removedWords += wj;
      }
    }
  }

  return {
    kept: items.filter((_, i) => !drop.has(i)),
    removed: drop.size,
    removedWords,
  };
}

/**
 * The same, for the JSONL lines the ingest stages buffer before writing.
 *
 * Every stage holds its output as encoded lines rather than records, so this
 * saves each one re-deriving the same two accessors.
 *
 * A copy is deduplicated only against copies FILED IN THE SAME YEAR. The
 * longest copy of a composition filed again in a later year used to erase the
 * earlier year's original outright, and the consumers that split a voice by
 * era — the `hyphos reference` stage above all — can never recover it: a
 * text first written in 2020 and re-sent longer in 2024 left that stage with
 * nothing at all to keep from it. A composition may therefore speak once per
 * year it was filed in; within a year, still only the fullest copy survives.
 * A line whose year cannot be read forms its own partition, so undated
 * duplicates still collapse against each other.
 */
export function dropNearDuplicateLines(lines: string[]): DedupeResult<string> {
  const yearOf = (l: string): number | null =>
    recordYear(String((JSON.parse(l) as { ts?: unknown }).ts ?? ""));
  const byYear = new Map<number | null, string[]>();
  for (const l of lines) {
    const y = yearOf(l);
    const part = byYear.get(y);
    if (part) part.push(l);
    else byYear.set(y, [l]);
  }
  const kept: string[] = [];
  let removed = 0;
  let removedWords = 0;
  for (const part of byYear.values()) {
    const r = dropNearDuplicates(
      part,
      (l) => String((JSON.parse(l) as { text?: unknown }).text ?? ""),
      (l) => Number((JSON.parse(l) as { words?: unknown }).words ?? 0),
    );
    kept.push(...r.kept);
    removed += r.removed;
    removedWords += r.removedWords;
  }
  return { kept, removed, removedWords };
}
