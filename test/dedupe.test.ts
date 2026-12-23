import { describe, it, expect } from "vitest";
import {
  dropNearDuplicates,
  dropNearDuplicateLines,
  shingles,
  DEDUP_MIN_WORDS,
} from "../src/lib/dedupe.js";

/**
 * The two guards are the whole point of this primitive: a length floor, so
 * repeated acknowledgements survive, and Jaccard rather than containment, so a
 * short message quoted inside a long one is not mistaken for a copy of it.
 */

interface Rec {
  text: string;
  words: number;
}
const rec = (text: string): Rec => ({
  text,
  words: text.split(/\s+/).filter(Boolean).length,
});
const run = (items: Rec[]) =>
  dropNearDuplicates(
    items,
    (r) => r.text,
    (r) => r.words,
  );

const LETTER =
  "I am writing about the scope of the work we discussed on the call and the " +
  "timeline that follows from it, which I would like to confirm before " +
  "anything else is committed to the plan for the coming quarter";

describe("dropNearDuplicates", () => {
  it("keeps one copy of a composition that was sent several times", () => {
    const { kept, removed } = run([rec(LETTER), rec(LETTER), rec(LETTER)]);
    expect(kept).toHaveLength(1);
    expect(removed).toBe(2);
  });

  it("keeps the fullest copy, not the first one seen", () => {
    const full = rec(LETTER + " and one further point about the budget");
    const { kept } = run([rec(LETTER), full]);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.words).toBe(full.words);
  });

  it("preserves the order of what it keeps", () => {
    const a = rec("first distinct message with quite a few words in it here");
    const b = rec(LETTER);
    const c = rec("third distinct message with quite a few words in it here");
    const { kept } = run([a, b, rec(LETTER), c]);
    expect(kept.map((r) => r.text)).toEqual([a.text, b.text, c.text]);
  });

  it("leaves distinct compositions alone", () => {
    const { kept, removed } = run([
      rec(LETTER),
      rec(
        "an entirely different message about the release train and the cadence " +
          "we want for it over the next couple of months, nothing to do with scope",
      ),
    ]);
    expect(kept).toHaveLength(2);
    expect(removed).toBe(0);
  });

  it("never touches messages below the floor — repetition there is the voice", () => {
    const items = Array.from({ length: 6 }, () => rec("ok will do"));
    const { kept, removed } = run(items);
    expect(kept).toHaveLength(6);
    expect(removed).toBe(0);
    expect(items[0]!.words).toBeLessThan(DEDUP_MIN_WORDS);
  });

  it("does NOT delete a short message merely quoted inside a long one", () => {
    // Containment would score the short text 1.0 against the long one; Jaccard
    // does not, because the long text has far more runs the short one lacks.
    const quoted = rec(
      "the timeline that follows from it, which I would like to confirm before " +
        "anything else is committed",
    );
    const containing = rec(
      LETTER +
        " " +
        "There are several further considerations that bear on this decision, " +
        "including the staffing available in the period, the dependencies that " +
        "have not yet been resolved, and the question of who signs it off.",
    );
    const { kept, removed } = run([containing, quoted]);
    expect(removed).toBe(0);
    expect(kept).toHaveLength(2);
  });

  it("reports the words carried by what it removed", () => {
    const { removedWords } = run([rec(LETTER), rec(LETTER)]);
    expect(removedWords).toBe(rec(LETTER).words);
  });

  it("handles an empty input and a single record", () => {
    expect(run([]).kept).toHaveLength(0);
    expect(run([rec(LETTER)]).kept).toHaveLength(1);
  });
});

describe("dropNearDuplicateLines", () => {
  const line = (ts: string, text: string, words: number): string =>
    JSON.stringify({ ts, source: "test:x", lang: "en", words, text });

  it("keeps a copy filed in a different year, so era-split consumers keep the earlier original", () => {
    // The 2024 resend is the longer copy, so longest-wins used to erase the
    // 2020 original outright — leaving a pre-2023 reference corpus with
    // nothing to keep for this composition.
    const original = line("2020-05-05T10:00:00Z", LETTER, 30);
    const resend = line(
      "2024-05-05T10:00:00Z",
      LETTER + " and one further point about the budget",
      36,
    );
    const r = dropNearDuplicateLines([original, resend]);
    expect(r.kept).toHaveLength(2);
    expect(r.removed).toBe(0);
  });

  it("still collapses duplicates within one filing year", () => {
    const a = line("2020-05-05T10:00:00Z", LETTER, 30);
    const fuller = line(
      "2020-06-06T10:00:00Z",
      LETTER + " and one further point about the budget",
      36,
    );
    const r = dropNearDuplicateLines([a, fuller]);
    expect(r.kept).toHaveLength(1);
    expect(JSON.parse(r.kept[0]!).words).toBe(36);
    expect(r.removed).toBe(1);
  });

  it("collapses duplicates whose year cannot be read against each other", () => {
    const a = line("", LETTER, 30);
    const b = line("", LETTER, 30);
    const r = dropNearDuplicateLines([a, b]);
    expect(r.kept).toHaveLength(1);
    expect(r.removed).toBe(1);
  });

  it("keeps a resend whose UTC day falls in a later year off the original", () => {
    // The resend's timestamp reads Dec 31 locally (leading field 2022) but
    // January 1 2023 in UTC. The filing-year partition speaks UTC years —
    // the same resolver the reference stage's cutoff uses — so the resend
    // cannot share the original's partition, cannot displace it, and the
    // reference corpus keeps the copy its own rule accepts.
    const original = line("2022-06-01T12:00:00Z", LETTER, 30);
    const resend = line(
      "2022-12-31T19:30:00-05:00",
      LETTER + " and one further point about the budget",
      36,
    );
    const r = dropNearDuplicateLines([original, resend]);
    expect(r.kept).toHaveLength(2);
    expect(r.removed).toBe(0);
  });

  it("keeps a bare-year resend off the dated original", () => {
    // A bare four-digit year names no calendar day, so the reference stage
    // rejects it as undated — but a year can be read from it, and grouping
    // it with that year's dated records let the longer resend remove the
    // dated original, the only copy the day resolver could keep. It files
    // with the undated now.
    const original = line("2020-05-05T10:00:00Z", LETTER, 30);
    const resend = line(
      "2020",
      LETTER + " and one further point about the budget",
      36,
    );
    const r = dropNearDuplicateLines([original, resend]);
    expect(r.kept).toHaveLength(2);
    expect(r.removed).toBe(0);
  });

  it("keeps the clean copy when the fuller resend carries an em dash", () => {
    // The fuller copy would win on length alone, but it carries the engine's
    // AI marker and the reference stage rejects marked texts — keeping it
    // would leave the composition with no copy the reference corpus accepts.
    const clean = line("2021-03-01", LETTER, 30);
    const marked = line(
      "2021-03-02",
      LETTER + " — and one further point about the budget",
      36,
    );
    const r = dropNearDuplicateLines([clean, marked]);
    expect(r.kept).toHaveLength(1);
    expect(JSON.parse(r.kept[0]!).text).toBe(LETTER);
    expect(r.removed).toBe(1);
  });

  it("still keeps the fullest copy when every copy carries the marker", () => {
    const short = line("2021-03-01", LETTER + " — tail", 31);
    const full = line(
      "2021-03-02",
      LETTER + " — and one further point about the budget",
      36,
    );
    const r = dropNearDuplicateLines([short, full]);
    expect(r.kept).toHaveLength(1);
    expect(JSON.parse(r.kept[0]!).words).toBe(36);
  });

  it("returns survivors in input order when filing years interleave", () => {
    // Per-year output arrays used to reorder records whose years interleave;
    // survivors must come back filtered by original position.
    const texts = [
      "alpha record with enough words to clear the floor here",
      "beta record with enough words to clear the floor here",
      "gamma record with enough words to clear the floor here",
      "delta record with enough words to clear the floor here",
    ];
    const lines = [
      line("2020-01-01", texts[0]!, 12),
      line("2021-01-01", texts[1]!, 12),
      line("2020-01-02", texts[2]!, 12),
      line("2021-01-02", texts[3]!, 12),
    ];
    const r = dropNearDuplicateLines(lines);
    expect(r.kept).toEqual(lines);
  });

  it("survives a six-figure input without blowing the argument list", () => {
    // The per-year survivor arrays used to be spread into one push — a
    // spread argument is one argument, and 150k records in a year threw
    // RangeError before a line was ever written.
    const lines: string[] = [];
    for (let i = 0; i < 150_000; i++)
      lines.push(line("2020-01-01", "short habit number " + i, 3));
    const r = dropNearDuplicateLines(lines);
    expect(r.kept).toHaveLength(150_000);
    expect(r.removed).toBe(0);
  });
});

describe("shingles", () => {
  it("produces overlapping five-word runs, case and punctuation folded", () => {
    expect([...shingles("One two three four five six")]).toEqual([
      "one two three four five",
      "two three four five six",
    ]);
    expect(shingles("One, two! three? four. five")).toEqual(
      shingles("one two three four five"),
    );
  });

  it("is empty for a text shorter than one run", () => {
    expect(shingles("one two three four").size).toBe(0);
  });

  it("keeps Greek words, so Greek compositions compare as text", () => {
    // Stripping non-Latin scripts made a Greek text normalize to no words:
    // identical copies compared as two empties and every one of them survived.
    const runs = shingles("πρέπει να δούμε το θέμα ξανά και να");
    expect(runs.size).toBeGreaterThan(0);
    expect(shingles("Πρέπει να δούμε το θέμα ξανά και να")).toEqual(runs);
  });
});
