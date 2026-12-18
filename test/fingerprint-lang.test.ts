import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runFingerprint } from "../src/stages/fingerprint.js";

/**
 * The language invariant is register-independent: non-English writing
 * contributes rhythm and register signal only, never vocabulary. The stage
 * used to enforce that for chat rows alone — a Greek essay landed in the
 * register's full fingerprint (Greek words in its top openers) and a Greek
 * mail row was dropped outright, kept by the reference stage yet profiled
 * by nothing. Every register now gets the same split.
 */

const tmpDirs: string[] = [];
const savedEnv = { ...process.env };

/** One Greek sentence, ~30 words. */
const GREEK_SENTENCE =
  "πρέπει να δούμε το θέμα ξανά και να αποφασίσουμε τι θα κάνουμε με το " +
  "σχέδιο που συζητήσαμε χθες το βράδυ για την επόμενη χρονιά ώστε να " +
  "είμαστε έτοιμοι για ό,τι ακολουθεί στο διάστημα που έρχεται";

/** A Greek text past the rhythm bucket's 500-word floor. */
function greekText(copies: number): string {
  return Array.from(
    { length: copies },
    (_, i) => `${GREEK_SENTENCE}, μέρος ${i + 1}.`,
  ).join(" ");
}

function setup(files: Record<string, string[]>): string {
  const corpus = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-lang-c-"));
  const profiles = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-lang-p-"));
  tmpDirs.push(corpus, profiles);
  process.env.HYPHOS_CORPUS = corpus;
  process.env.HYPHOS_PROFILES = profiles;
  for (const [name, lines] of Object.entries(files)) {
    fs.writeFileSync(
      path.join(corpus, name),
      lines.map((l) => l + "\n").join(""),
    );
  }
  return profiles;
}

afterEach(() => {
  vi.restoreAllMocks();
  process.env = { ...savedEnv };
  for (const d of tmpDirs.splice(0))
    fs.rmSync(d, { recursive: true, force: true });
});

describe("the fingerprint language split", () => {
  it("keeps a Greek essay out of the register's vocabulary and gives it rhythm", () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    // The tag and salvage stages write no language tag; classification
    // happens in the fingerprint stage.
    const profiles = setup({
      "tagged.jsonl": [
        JSON.stringify({
          ts: "2019-01-01",
          register: "editorial",
          words: 12,
          text: "the release went out this morning and the checks are green",
        }),
        JSON.stringify({
          ts: "2019-01-02",
          register: "editorial",
          words: 580,
          text: greekText(18),
        }),
      ],
    });
    expect(runFingerprint()).toBe(0);

    const fpPath = path.join(profiles, "editorial", "fingerprint.json");
    expect(fs.existsSync(fpPath)).toBe(true);
    const fp = JSON.parse(fs.readFileSync(fpPath, "utf8"));
    const openers = (fp.top_sentence_openers as [string, number][])
      .map(([w]) => w)
      .join(" ");
    expect(openers).toContain("the");
    // The Greek row's opening word must not reach the vocabulary profile.
    expect(openers).not.toContain("πρέπει");

    const rhythmPath = path.join(profiles, "editorial", "rhythm.json");
    expect(fs.existsSync(rhythmPath)).toBe(true);
    const rhythm = JSON.parse(fs.readFileSync(rhythmPath, "utf8"));
    expect(rhythm.signal).toContain("rhythm-only");
    expect(rhythm.words).toBeGreaterThan(500);
    // A rhythm-only profile carries no vocabulary keys at all.
    expect(rhythm.top_sentence_openers).toBeUndefined();
  });

  it("profiles a long Greek mail row as rhythm-only instead of dropping it", () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const profiles = setup({
      "email-greek.jsonl": [
        JSON.stringify({
          ts: "2019-06-01",
          source: "email:greek",
          lang: "el",
          words: 580,
          text: greekText(18),
        }),
      ],
    });
    expect(runFingerprint()).toBe(0);

    const dir = path.join(profiles, "email-greek");
    expect(fs.existsSync(path.join(dir, "fingerprint.json"))).toBe(false);
    const rhythm = JSON.parse(
      fs.readFileSync(path.join(dir, "rhythm.json"), "utf8"),
    );
    expect(rhythm.signal).toContain("rhythm-only");
    expect(rhythm.messages).toBe(1);
  });

  it("keeps an untagged English row in the full profile, not the rhythm bucket", () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    // Missing lang once meant "not English" for chat sources; the fallback
    // classification must not swing the other way and exile untagged
    // English writing from its own vocabulary profile.
    const profiles = setup({
      "chat-probe.jsonl": [
        JSON.stringify({
          ts: 1612541653050,
          source: "chat:probe",
          words: 13,
          text: "the release went out this morning and the checks are green",
        }),
      ],
    });
    expect(runFingerprint()).toBe(0);
    const fpPath = path.join(profiles, "chat-probe", "fingerprint.json");
    expect(fs.existsSync(fpPath)).toBe(true);
    expect(
      fs.existsSync(path.join(profiles, "chat-probe", "rhythm.json")),
    ).toBe(false);
  });

  it("splits an untagged mixed row per paragraph, not by its majority", () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    // Whole-record classification tagged a mixed record with its majority
    // language, so the Greek paragraph's openers reached the English
    // vocabulary profile. The split the ingests apply classifies each chunk
    // with the language it is written in.
    const english =
      "the release went out this morning and the checks are green so far " +
      "today across every environment we watch closely";
    const profiles = setup({
      "tagged.jsonl": [
        JSON.stringify({
          ts: "2019-01-01",
          register: "editorial",
          words: 600,
          text: english + "\n\n" + greekText(18),
        }),
      ],
    });
    expect(runFingerprint()).toBe(0);

    const fp = JSON.parse(
      fs.readFileSync(
        path.join(profiles, "editorial", "fingerprint.json"),
        "utf8",
      ),
    );
    const openers = (fp.top_sentence_openers as [string, number][])
      .map(([w]) => w)
      .join(" ");
    expect(openers).toContain("the");
    expect(openers).not.toContain("πρέπει");
    const rhythm = JSON.parse(
      fs.readFileSync(path.join(profiles, "editorial", "rhythm.json"), "utf8"),
    );
    expect(rhythm.signal).toContain("rhythm-only");
    expect(rhythm.words).toBeGreaterThan(500);
  });

  it("withdraws the stale vocabulary profile when a register turns rhythm-only", () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const profiles = setup({
      "tagged.jsonl": [
        JSON.stringify({
          ts: "2019-01-01",
          register: "editorial",
          words: 12,
          text: "the release went out this morning and the checks are green",
        }),
      ],
    });
    const dir = path.join(profiles, "editorial");
    expect(runFingerprint()).toBe(0);
    expect(fs.existsSync(path.join(dir, "fingerprint.json"))).toBe(true);
    // A file the stage never writes (whatever it is named) sits beside the
    // profiles, plus a stale typo catalog, when the register's material
    // turns non-English.
    fs.writeFileSync(path.join(dir, "notes.md"), "not a stage output");
    fs.writeFileSync(path.join(dir, "typos.json"), '{"teh": "the"}');

    const corpus = process.env.HYPHOS_CORPUS!;
    fs.writeFileSync(
      path.join(corpus, "tagged.jsonl"),
      JSON.stringify({
        ts: "2019-01-02",
        register: "editorial",
        words: 580,
        text: greekText(18),
      }) + "\n",
    );
    expect(runFingerprint()).toBe(0);

    // The reclassified register offers rhythm only: the stale fingerprint
    // and typo catalog would keep it scoreable against a profile the corpus
    // no longer supports. The removal touches the files the stage writes;
    // the file it never writes is left alone.
    expect(fs.existsSync(path.join(dir, "rhythm.json"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "fingerprint.json"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "typos.json"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "notes.md"))).toBe(true);
  });

  it("keeps both profiles when a register has English and non-English material", () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const profiles = setup({
      "tagged.jsonl": [
        JSON.stringify({
          ts: "2019-01-01",
          register: "editorial",
          words: 12,
          text: "the release went out this morning and the checks are green",
        }),
        JSON.stringify({
          ts: "2019-01-02",
          register: "editorial",
          words: 580,
          lang: "el",
          text: greekText(18),
        }),
      ],
    });
    expect(runFingerprint()).toBe(0);
    const dir = path.join(profiles, "editorial");
    expect(fs.existsSync(path.join(dir, "fingerprint.json"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "rhythm.json"))).toBe(true);
  });
});
