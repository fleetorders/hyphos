/**
 * Stage 2 — stylometric fingerprints per register bucket. Model-free
 * measurements of how the user writes; all numeric behavior goes through the
 * shared helpers in ../lib.
 *
 * Non-English rows (greeklish and Greek, in every register — chat, mail and
 * essay alike) are pooled per bucket into a rhythm-only fingerprint: they
 * contribute rhythm, punctuation and casing habits, never vocabulary. A row
 * arriving without a language tag is tagged here before that split, so an
 * untagged source cannot smuggle non-English text into vocabulary work.
 */
import fs from "node:fs";
import path from "node:path";
import { Counter } from "../lib/counter.js";
import { pyRound, mean, median } from "../lib/num.js";
import { words, typoTokens, sentencesOf, recordYear } from "../lib/text.js";
import { corpusDir, profilesDir } from "../lib/paths.js";
import { splitByLang } from "../lib/lang.js";

const PUNCT = [
  ".",
  ",",
  ";",
  ":",
  "!",
  "?",
  "—",
  "–",
  "-",
  "(",
  ")",
  '"',
  "'",
  "…",
];
const CONNECTORS = [
  "so",
  "thus",
  "also",
  "then",
  "but",
  "though",
  "however",
  "actually",
  "basically",
  "anyway",
  "instead",
  "meaning",
  "plus",
  "regarding",
  "since",
  "therefore",
  "besides",
  "otherwise",
  "still",
  "yet",
];
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}]/gu;
const CONTRACTION_RE = /\b\w+'(s|t|re|ve|ll|d|m)\b/gi;
const ELLIPSIS_RE = /\.\.\.|…/g;

// The transferable subset (non-English contributes rhythm, never vocabulary).
const RHYTHM_KEYS = [
  "messages",
  "words",
  "sentence_len",
  "message_len_p50",
  "punct_per_1k_words",
  "lowercase_sentence_start_rate",
  "allcaps_word_per_1k",
  "emoji_per_1k",
  "ellipses_per_1k",
] as const;

export interface Fingerprint {
  messages: number;
  words: number;
  sentence_len: { mean: number; p50: number; p90: number };
  message_len_p50: number;
  punct_per_1k_words: Record<string, number>;
  lowercase_sentence_start_rate: number;
  allcaps_word_per_1k: number;
  emoji_per_1k: number;
  contractions_per_1k: number;
  ellipses_per_1k: number;
  avg_word_len: number;
  unique_word_ratio: number;
  top_sentence_openers: [string, number][];
  connector_use_per_1k: Record<string, number>;
  typo_per_1k?: number;
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let n = 0;
  let i = haystack.indexOf(needle);
  while (i !== -1) {
    n++;
    i = haystack.indexOf(needle, i + needle.length);
  }
  return n;
}

// At least one cased char, and no lowercase ones (digits/punctuation alone do
// not count).
function isUpperPy(w: string): boolean {
  return w !== w.toLowerCase() && w === w.toUpperCase();
}

// The leading char is cased and lowercase (a digit or mark does not count).
function firstCharIsLower(s: string): boolean {
  const c = s.slice(0, 1);
  return c.length > 0 && c === c.toLowerCase() && c !== c.toUpperCase();
}

let DICT: Set<string> | null = null;
function dictionary(): Set<string> {
  if (DICT === null) {
    try {
      DICT = new Set(
        fs
          .readFileSync("/usr/share/dict/words", "utf8")
          .split("\n")
          .map((w) => w.trim().toLowerCase()),
      );
    } catch {
      DICT = new Set();
    }
  }
  return DICT;
}

const EDIT_LETTERS = "abcdefghijklmnopqrstuvwxyz'";

// Yields edit-distance-1 forms in a fixed order: deletes, swaps, replaces,
// inserts. Order matters — the first dictionary hit wins.
function* edit1Forms(w: string): Generator<string> {
  const splits: [string, string][] = [];
  for (let i = 0; i <= w.length; i++) splits.push([w.slice(0, i), w.slice(i)]);
  for (const [a, b] of splits) if (b) yield a + b.slice(1); // delete
  for (const [a, b] of splits)
    if (b.length > 1) yield a + b[1] + b[0] + b.slice(2); // swap
  for (const [a, b] of splits)
    if (b) for (const c of EDIT_LETTERS) yield a + c + b.slice(1); // replace
  for (const [a, b] of splits) for (const c of EDIT_LETTERS) yield a + c + b; // insert
}

function typoCatalog(texts: string[]): {
  count: number;
  catalog: Record<string, string>;
} {
  const d = dictionary();
  if (d.size === 0) return { count: 0, catalog: {} };

  const known = (w: string): boolean => {
    if (w.includes("'") || d.has(w)) return true;
    for (const suf of ["s", "es", "ed", "ing", "ly", "er", "est"]) {
      if (w.endsWith(suf) && d.has(w.slice(0, w.length - suf.length)))
        return true;
    }
    if (w.endsWith("ing") && d.has(w.slice(0, -3) + "e")) return true; // staging, writing
    if (w.endsWith("ed") && d.has(w.slice(0, -1))) return true; // merged, shared
    return false;
  };

  const freq = new Counter<string>();
  for (const t of texts) for (const w of typoTokens(t)) freq.add(w);

  const catalog: Record<string, string> = {};
  let count = 0;
  for (const [w, n] of freq.entries()) {
    if (n > 2 || known(w)) continue;
    for (const form of edit1Forms(w)) {
      if (d.has(form) && freq.get(form) >= Math.max(3 * n, 3)) {
        catalog[w] = form;
        count += n;
        break;
      }
    }
  }
  return { count, catalog };
}

export function fingerprint(texts: string[]): Fingerprint {
  const nMsgs = texts.length;
  const wordsAll: string[] = [];
  const sentLens: number[] = [];
  const msgLens: number[] = [];
  const punct = new Counter<string>();
  const firstWords = new Counter<string>();
  const connectors = new Counter<string>();
  let lowerStarts = 0;
  let capsWords = 0;
  let emoji = 0;
  let contractions = 0;
  let ellipses = 0;

  for (const t of texts) {
    const ws = words(t);
    for (const w of ws) wordsAll.push(w.toLowerCase());
    msgLens.push(ws.length);
    for (const s of sentencesOf(t)) {
      const sw = words(s);
      if (sw.length === 0) continue;
      sentLens.push(sw.length);
      firstWords.add(sw[0]!.toLowerCase());
      if (firstCharIsLower(s)) lowerStarts++;
    }
    for (const p of PUNCT) punct.add(p, countOccurrences(t, p));
    for (const w of ws) if (w.length > 2 && isUpperPy(w)) capsWords++;
    emoji += (t.match(EMOJI_RE) ?? []).length;
    contractions += (t.match(CONTRACTION_RE) ?? []).length;
    ellipses += (t.match(ELLIPSIS_RE) ?? []).length;
    // Add every connector in list order (k may be 0) — each key is created
    // even at zero, so the canonical list order is the tie-break for
    // most_common. The zero entries are filtered from the OUTPUT below, not
    // from the ranking population.
    for (const c of CONNECTORS) {
      let k = 0;
      for (const w of ws) if (w.toLowerCase() === c) k++;
      connectors.add(c, k);
    }
  }

  const totalWords = wordsAll.length || 1;
  const totalSents = sentLens.length || 1;
  const per1k = (x: number): number => pyRound((x * 1000) / totalWords, 2);

  const sortedSent = [...sentLens].sort((a, b) => a - b);
  const punctOut: Record<string, number> = {};
  for (const [p, c] of punct.entries()) if (c) punctOut[p] = per1k(c);
  const connectorOut: Record<string, number> = {};
  for (const [c, k] of connectors.mostCommon(12))
    if (k) connectorOut[c] = per1k(k);

  return {
    messages: nMsgs,
    words: totalWords,
    sentence_len: {
      mean: sentLens.length ? pyRound(mean(sentLens), 1) : 0,
      p50: sentLens.length ? median(sentLens) : 0,
      p90: sentLens.length ? sortedSent[Math.trunc(totalSents * 0.9) - 1]! : 0,
    },
    message_len_p50: msgLens.length ? median(msgLens) : 0,
    punct_per_1k_words: punctOut,
    lowercase_sentence_start_rate: pyRound(lowerStarts / totalSents, 3),
    allcaps_word_per_1k: per1k(capsWords),
    emoji_per_1k: per1k(emoji),
    contractions_per_1k: per1k(contractions),
    ellipses_per_1k: per1k(ellipses),
    avg_word_len: pyRound(
      wordsAll.reduce((s, w) => s + w.length, 0) / totalWords,
      2,
    ),
    unique_word_ratio: pyRound(new Set(wordsAll).size / totalWords, 3),
    top_sentence_openers: firstWords.mostCommon(15),
    connector_use_per_1k: connectorOut,
  };
}

function rhythmOnly(fp: Fingerprint): Record<string, unknown> {
  const r: Record<string, unknown> = {};
  const src = fp as unknown as Record<string, unknown>;
  for (const k of RHYTHM_KEYS) if (k in fp) r[k] = src[k];
  r["signal"] =
    "rhythm-only (non-English contributes rhythm, never vocabulary)";
  return r;
}

// Kept exported from this module for compatibility: the primitive now lives
// in ../lib (the dedupe pass reads filing years from record lines too).
export { recordYear } from "../lib/text.js";

function readJsonl(file: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (line.length === 0) continue;
    out.push(JSON.parse(line));
  }
  return out;
}

/** One-space-indented JSON with literal non-ASCII. */
function dumpJson(obj: unknown): string {
  return JSON.stringify(obj, null, 1);
}

export function runFingerprint(): number {
  const corpus = corpusDir();
  const profiles = profilesDir();
  const buckets = new Map<string, string[]>();
  const rhythmBuckets = new Map<string, string[]>();
  const push = (m: Map<string, string[]>, k: string, v: string): void => {
    const arr = m.get(k);
    if (arr) arr.push(v);
    else m.set(k, [v]);
  };

  for (const fname of ["tagged.jsonl", "salvaged.jsonl"]) {
    const f = path.join(corpus, fname);
    if (fs.existsSync(f)) {
      for (const o of readJsonl(f)) {
        const text = o["text"] as string;
        const register = o["register"] as string;
        // The tag and salvage stages write no language tag; an untagged row
        // is classified here so a Greek essay lands in the rhythm bucket,
        // not in the register's vocabulary profile. Classification is per
        // paragraph (the split the ingests apply), so a mixed record's
        // minority language cannot ride along into the majority's profile.
        if (typeof o["lang"] === "string") {
          if (o["lang"] !== "en") push(rhythmBuckets, register, text);
          else push(buckets, register, text);
          continue;
        }
        for (const [lang, chunk] of splitByLang(text)) {
          if (lang !== "en") push(rhythmBuckets, register, chunk);
          else push(buckets, register, chunk);
        }
      }
    }
  }

  const listing = fs.existsSync(corpus) ? fs.readdirSync(corpus) : [];
  const emailFiles = listing
    .filter((f) => f.startsWith("email-") && f.endsWith(".jsonl"))
    .sort();
  const chatFiles = listing
    .filter((f) => f.startsWith("chat-") && f.endsWith(".jsonl"))
    .sort();
  for (const fname of [...emailFiles, ...chatFiles]) {
    const kind = fname.startsWith("email-") ? "email" : "chat";
    for (const o of readJsonl(path.join(corpus, fname))) {
      let stem =
        ((o["source"] as string) ?? `${kind}:x`).split(/:(.*)/s)[1] ?? "x";
      if (stem.endsWith("-account")) stem = stem.slice(0, -8);
      const bucket = `${kind}-${stem}`;
      const text = o["text"] as string;
      const fileChunk = (lang: string, chunk: string): void => {
        if (lang !== "en") {
          // Rhythm-only for every register, not chat alone: a non-English
          // mail row used to be dropped outright and a non-English essay row
          // used to reach the vocabulary profile — both against the language
          // rule.
          push(rhythmBuckets, bucket, chunk);
          return;
        }
        push(buckets, bucket, chunk);
        const y = recordYear(String(o["ts"] ?? ""));
        if (y !== null && y < 2023) push(buckets, `${bucket}-pre2023`, chunk);
        else if (y !== null && y >= 2024)
          push(buckets, `${bucket}-recent`, chunk);
      };
      if (typeof o["lang"] === "string") fileChunk(o["lang"], text);
      else
        for (const [lang, chunk] of splitByLang(text)) fileChunk(lang, chunk);
    }
  }

  // A period sub-bucket that holds every record of its parent describes the
  // same corpus under a second name: it advertises a register that does not
  // exist, and any guide written for it would duplicate the parent's. Drop it
  // and say so, rather than leaving a phantom to be discovered later.
  for (const suffix of ["-pre2023", "-recent"]) {
    for (const name of [...buckets.keys()]) {
      if (!name.endsWith(suffix)) continue;
      const parent = name.slice(0, -suffix.length);
      const p = buckets.get(parent);
      if (p && p.length === buckets.get(name)!.length) {
        buckets.delete(name);
        process.stdout.write(
          `${name}: skipped — every record of ${parent} falls in this period, ` +
            `so the sub-profile would duplicate it\n`,
        );
      }
    }
  }

  if (buckets.size === 0 && rhythmBuckets.size === 0) {
    process.stderr.write("no corpus files found\n");
    return 1;
  }

  // The register directories whose profile files THIS run still backs.
  // Stale-profile withdrawal is decided from these sets after both write
  // loops, not inside them: the loops only visit registers this run
  // produces, so an in-loop removal missed every register that left the
  // corpus, an obsolete -pre2023/-recent sub-bucket, and a register that
  // turned entirely non-English below the rhythm floor (the loop's own
  // 500-word skip jumped past the withdrawal) — scoring kept reading
  // profiles the corpus no longer supported.
  const wroteTypos = new Set<string>();
  const liveRhythm = new Set<string>();

  for (const [name, texts] of buckets) {
    const d = path.join(profiles, name);
    fs.mkdirSync(d, { recursive: true });
    const fp = fingerprint(texts);
    const { count: nTypos, catalog } = typoCatalog(texts);
    fp.typo_per_1k = pyRound((nTypos * 1000) / Math.max(fp.words, 1), 2);
    fs.writeFileSync(path.join(d, "fingerprint.json"), dumpJson(fp));
    if (Object.keys(catalog).length > 0) {
      fs.writeFileSync(path.join(d, "typos.json"), dumpJson(catalog));
      wroteTypos.add(name);
    }
    process.stdout.write(
      `${name}: ${fp.messages} msgs, ${fp.words} words, sent p50 ${fp.sentence_len.p50}, ` +
        `typos/1k ${fp.typo_per_1k} (${Object.keys(catalog).length} distinct)\n`,
    );
  }

  for (const [name, texts] of rhythmBuckets) {
    const totalWords = texts.reduce(
      (s, t) => s + t.split(/\s+/).filter(Boolean).length,
      0,
    );
    if (totalWords < 500) continue;
    liveRhythm.add(name);
    const d = path.join(profiles, name);
    fs.mkdirSync(d, { recursive: true });
    const r = rhythmOnly(fingerprint(texts));
    fs.writeFileSync(path.join(d, "rhythm.json"), dumpJson(r));
    const sl = r["sentence_len"] as { p50: number };
    process.stdout.write(
      `${name} [rhythm-only]: ${r["messages"]} msgs, ${r["words"]} non-en words, sent p50 ${sl.p50}\n`,
    );
  }

  // Withdraw every profile file this stage owns that this run does not back.
  // Only the three file names this stage writes are ever removed, from
  // register directories one level down: a rule overlay or anything else a
  // user keeps in a register directory is not this stage's to touch.
  if (fs.existsSync(profiles)) {
    for (const name of fs.readdirSync(profiles)) {
      const d = path.join(profiles, name);
      const st = fs.statSync(d, { throwIfNoEntry: false });
      if (st === undefined || !st.isDirectory()) continue;
      const keep: Record<string, boolean> = {
        "fingerprint.json": buckets.has(name),
        "typos.json": wroteTypos.has(name),
        "rhythm.json": liveRhythm.has(name),
      };
      for (const [file, live] of Object.entries(keep)) {
        const p = path.join(d, file);
        if (!live && fs.existsSync(p)) {
          fs.rmSync(p, { force: true });
          process.stdout.write(
            `${name}: removed stale ${file} — this run's corpus no longer backs it\n`,
          );
        }
      }
    }
  }
  return 0;
}
