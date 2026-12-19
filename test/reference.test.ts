import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runReference } from "../src/stages/reference.js";
import { runFingerprint } from "../src/stages/fingerprint.js";

/**
 * The reference corpus is the voice's last line of defense against learning
 * from the drafting agent's own output: everything dated in the agent era,
 * everything undated, every AI-marked text and every duplicate must be out,
 * and the provenance must say so. These cases pin each exclusion, the
 * register split, the reviewed-chat supersedence, and the guarantees around
 * the rebuild itself: recognized arguments only, a failed rebuild that
 * leaves the previous build alone, owner-only output permissions, and output
 * names the fingerprint stage can read directly.
 */

/** A minimal corpus record, as the ingest stages write them. */
function rec(fields: Record<string, unknown>): string {
  return JSON.stringify({
    ts: null,
    source: "test",
    lang: "en",
    words: 3,
    text: "some words here",
    ...fields,
  });
}

function writeJsonl(dir: string, name: string, records: string[]): void {
  fs.writeFileSync(path.join(dir, name), records.map((r) => r + "\n").join(""));
}

function run(dir: string, argv: string[] = []): number {
  process.env.HYPHOS_CORPUS = dir;
  return runReference(argv);
}

function outDir(dir: string): string {
  return path.join(dir, "reference-pre-agent");
}

/** The output file each register lands in, named for fingerprint to read. */
const OUT = {
  email: "email-reference.jsonl",
  chat: "chat-reference.jsonl",
  essay: "tagged.jsonl",
} as const;

function readLines(dir: string, name: string): Record<string, unknown>[] {
  const f = path.join(outDir(dir), name);
  if (!fs.existsSync(f)) return [];
  return fs
    .readFileSync(f, "utf8")
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l));
}

function provenance(dir: string): Record<string, any> {
  return JSON.parse(
    fs.readFileSync(path.join(outDir(dir), "provenance.json"), "utf8"),
  );
}

/** Run the stage with stderr captured, so refusal messages can be asserted. */
function runCapturing(
  dir: string,
  argv: string[] = [],
): { code: number; stderr: string } {
  process.env.HYPHOS_CORPUS = dir;
  const errs: string[] = [];
  const orig = process.stderr.write.bind(process.stderr);
  (process.stderr as { write: unknown }).write = (s: unknown) => {
    errs.push(String(s));
    return true;
  };
  try {
    return { code: runReference(argv), stderr: errs.join("") };
  } finally {
    (process.stderr as { write: unknown }).write = orig;
  }
}

describe("the reference corpus rebuild", () => {
  it("keeps only records dated before the agent era, in every timestamp shape", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "Fri, 01 Nov 2019 09:41:11 +0100", text: "mail kept" }), // RFC-5322
      rec({ ts: "Thu, 12 Jan 2023 09:00:00 +0000", text: "mail cut" }), // cutoff year
      rec({ ts: "2022-12-31T23:00:00.000Z", text: "iso kept" }), // ISO-8601
    ]);
    writeJsonl(dir, "chat-archived.jsonl", [
      rec({ ts: 1612541653050, text: "chat kept" }), // epoch ms, 2021
      rec({ ts: 1749263524733, text: "chat cut" }), // epoch ms, 2025
    ]);
    expect(run(dir)).toBe(0);

    const email = readLines(dir, OUT.email);
    const chat = readLines(dir, OUT.chat);
    expect(email.map((o) => o.text)).toEqual(["mail kept", "iso kept"]);
    expect(chat.map((o) => o.text)).toEqual(["chat kept"]);
  });

  it("applies the cutoff on the same UTC day the date range reports", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      // Written Dec 31 2022 at 23:30 -0500 — UTC Jan 1 2023. The cutoff reads
      // the UTC day, so it is agent era, and can never show up in the range.
      rec({ ts: "2022-12-31T23:30:00-0500", text: "boundary cut" }),
      rec({ ts: "2021-06-01T00:30:00+0500", text: "boundary kept" }),
      // An impossible date resolves to no calendar day: undated, not trusted.
      rec({ ts: "2022-99-99", text: "impossible date" }),
    ]);
    expect(run(dir)).toBe(0);
    expect(readLines(dir, OUT.email).map((o) => o.text)).toEqual([
      "boundary kept",
    ]);
    const prov = provenance(dir);
    expect(prov.registers[0].excluded.dateCutoff).toBe(1);
    expect(prov.registers[0].excluded.undated).toBe(1);
    expect(prov.registers[0].dateRange).toEqual({
      min: "2021-05-31",
      max: "2021-05-31",
    });
  });

  it("excludes undated and unresolvable records rather than trusting them", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "Fri, 01 Nov 2019 09:41:11 +0100", text: "dated" }),
      rec({ ts: null, text: "no timestamp" }),
      rec({ ts: "last tuesday", text: "unresolvable" }),
    ]);
    expect(run(dir)).toBe(0);
    const email = readLines(dir, OUT.email);
    expect(email.map((o) => o.text)).toEqual(["dated"]);
    expect(provenance(dir).registers[0].excluded.undated).toBe(2);
  });

  it("counts a non-object JSON row as malformed instead of crashing on it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    fs.writeFileSync(
      path.join(dir, "email-sent.jsonl"),
      rec({ ts: "2019-01-01", text: "good row" }) + "\nnull\n",
    );
    expect(run(dir)).toBe(0);
    expect(readLines(dir, OUT.email).map((o) => o.text)).toEqual(["good row"]);
    expect(provenance(dir).registers[0].excluded.malformed).toBe(1);
  });

  it("excludes an em-dash text as AI-influenced, per the curate marker", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2021-03-01", text: "clean text" }),
      rec({ ts: "2021-03-02", text: "marked text — with a dash" }),
    ]);
    expect(run(dir)).toBe(0);
    expect(readLines(dir, OUT.email).map((o) => o.text)).toEqual([
      "clean text",
    ]);
    expect(provenance(dir).registers[0].excluded.aiMarker).toBe(1);
  });

  it("reduces near-duplicate compositions to the fullest copy", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    const body =
      "the same composition sent twice should speak once in the reference corpus and not once per copy";
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2021-03-01", text: body, words: 30 }),
      rec({
        ts: "2021-03-02",
        text: body + " with a short tail added",
        words: 35,
      }),
    ]);
    expect(run(dir)).toBe(0);
    const email = readLines(dir, OUT.email);
    expect(email).toHaveLength(1);
    expect(email[0]!.words).toBe(35);
    expect(provenance(dir).registers[0].excluded.duplicates).toBe(1);
  });

  it("reduces the same composition filed in two exports to one copy", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    const body =
      "one letter archived in two mailboxes must still speak once, whatever export each copy arrived in";
    writeJsonl(dir, "email-first.jsonl", [
      rec({ ts: "2021-03-01", text: body, words: 31 }),
    ]);
    writeJsonl(dir, "email-second.jsonl", [
      rec({ ts: "2021-04-01", text: body + " and a closing line", words: 36 }),
    ]);
    expect(run(dir)).toBe(0);
    const email = readLines(dir, OUT.email);
    expect(email).toHaveLength(1);
    expect(email[0]!.words).toBe(36);
    const prov = provenance(dir);
    expect(prov.registers[0].excluded.duplicates).toBe(1);
    const kept = prov.registers[0].sources.map(
      (s: { file: string; kept: number }) => `${s.file}:${s.kept}`,
    );
    expect(kept).toEqual(["email-first.jsonl:0", "email-second.jsonl:1"]);
  });

  it("reduces duplicate Greek compositions too, not only Latin", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    const greek =
      "πρέπει να δούμε το θέμα ξανά και να αποφασίσουμε τι θα κάνουμε με το " +
      "σχέδιο που συζητήσαμε χθες το βράδυ για την επόμενη χρονιά ώστε να " +
      "είμαστε έτοιμοι";
    writeJsonl(dir, "chat-archived.jsonl", [
      rec({ ts: "2019-01-01", lang: "el", text: greek, words: 28 }),
      rec({ ts: "2019-01-02", lang: "el", text: greek, words: 28 }),
    ]);
    expect(run(dir)).toBe(0);
    expect(readLines(dir, OUT.chat)).toHaveLength(1);
    expect(provenance(dir).registers[1].excluded.duplicates).toBe(1);
  });

  it("reads the essay register from editorial-tagged rows only", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "tagged.jsonl", [
      rec({ ts: "2021-06-01", register: "editorial", text: "old essay" }),
      rec({ ts: "2026-06-01", register: "editorial", text: "new essay" }),
      rec({ ts: "2021-06-02", register: "technical-instruction" }),
    ]);
    writeJsonl(dir, "salvaged.jsonl", [
      rec({ ts: "2022-09-09", register: "editorial", text: "salvaged essay" }),
    ]);
    expect(run(dir)).toBe(0);
    const essay = readLines(dir, OUT.essay);
    expect(essay.map((o) => o.text)).toEqual(["old essay", "salvaged essay"]);
    const prov = provenance(dir);
    const essayReg = prov.registers[2];
    expect(essayReg.kept).toBe(2);
    expect(essayReg.dateRange).toEqual({
      min: "2021-06-01",
      max: "2022-09-09",
    });
    expect(essayReg.excluded.dateCutoff).toBe(1);
  });

  it("tags a kept record that arrived without a language tag", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    const greek =
      "πρέπει να δούμε το θέμα ξανά και να αποφασίσουμε τι θα κάνουμε με το " +
      "σχέδιο που συζητήσαμε χθες το βράδυ για την επόμενη χρονιά ώστε να " +
      "είμαστε έτοιμοι";
    writeJsonl(dir, "tagged.jsonl", [
      JSON.stringify({
        ts: "2019-01-01",
        register: "editorial",
        words: 28,
        text: greek,
      }),
    ]);
    expect(run(dir)).toBe(0);
    const essay = readLines(dir, OUT.essay);
    expect(essay).toHaveLength(1);
    expect(essay[0]!.lang).toBe("el");
    expect(provenance(dir).registers[2].langs).toEqual({ el: 1 });
  });

  it("creates an empty essay file when no register carries pre-era material", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2021-01-01", text: "only email" }),
    ]);
    expect(run(dir)).toBe(0);
    expect(fs.existsSync(path.join(outDir(dir), OUT.essay))).toBe(true);
    expect(fs.readFileSync(path.join(outDir(dir), OUT.essay), "utf8")).toBe("");
    const md = fs.readFileSync(path.join(outDir(dir), "PROVENANCE.md"), "utf8");
    expect(md).toContain("### essay — kept 0 records");
  });

  it("lets the reviewed owner-only voice set supersede the raw teams output", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    fs.mkdirSync(path.join(dir, "teams-review"));
    writeJsonl(dir, "chat-teams.jsonl", [
      rec({ ts: "2021-01-01", source: "chat:teams", text: "raw teams row" }),
    ]);
    writeJsonl(path.join(dir, "teams-review"), "voice.jsonl", [
      rec({ ts: "2021-02-01", source: "chat:teams", text: "reviewed row" }),
    ]);
    writeJsonl(dir, "chat-other.jsonl", [
      rec({ ts: "2021-03-01", source: "chat:facebook", text: "facebook row" }),
    ]);
    expect(run(dir)).toBe(0);
    const chat = readLines(dir, OUT.chat);
    expect(chat.map((o) => o.text)).toEqual(["reviewed row", "facebook row"]);
    expect(
      provenance(dir).registers[1].sources.map((s: { file: string }) => s.file),
    ).toEqual([path.join("teams-review", "voice.jsonl"), "chat-other.jsonl"]);
  });

  it("never reads the raw teams export when the reviewed set is absent", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "chat-teams.jsonl", [
      rec({ ts: "2021-01-01", source: "chat:teams", text: "unreviewed row" }),
    ]);
    expect(run(dir)).toBe(0);
    expect(readLines(dir, OUT.chat)).toEqual([]);
    expect(provenance(dir).registers[1].sources).toEqual([]);
  });

  it("keeps non-English records, tagged, per the language invariant", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2021-01-01", lang: "gr-latn", text: "rhythm-only row" }),
    ]);
    expect(run(dir)).toBe(0);
    expect(readLines(dir, OUT.email)).toHaveLength(1);
    const prov = provenance(dir);
    expect(prov.registers[0].langs).toEqual({ "gr-latn": 1 });
    expect(prov.languageRule).toContain("never vocabulary");
  });

  it("records the provenance: cutoff, exclusion rule, date ranges", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2016-02-01", text: "earliest" }),
      rec({ ts: "2022-11-30", text: "latest" }),
    ]);
    expect(run(dir)).toBe(0);
    const prov = provenance(dir);
    expect(prov.cutoff).toBe(2023);
    expect(prov.exclusionRule).toHaveLength(7);
    expect(prov.registers[0].dateRange).toEqual({
      min: "2016-02-01",
      max: "2022-11-30",
    });
    const md = fs.readFileSync(path.join(outDir(dir), "PROVENANCE.md"), "utf8");
    expect(md).toContain("Cutoff: records before 2023");
    expect(md).toContain("## Exclusion rule");
    expect(md).toContain("### email — kept 2 records");
    expect(md).toContain("2016-02-01 .. 2022-11-30");
  });

  it("writes output the fingerprint stage reads when pointed at it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2019-01-01", source: "email:ref", text: "reference mail" }),
    ]);
    writeJsonl(dir, "chat-archived.jsonl", [
      rec({ ts: "2019-02-01", source: "chat:ref", text: "reference chat" }),
    ]);
    writeJsonl(dir, "tagged.jsonl", [
      rec({ ts: "2019-03-01", register: "editorial", text: "reference essay" }),
    ]);
    expect(run(dir)).toBe(0);

    const profiles = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-prof-"));
    const prevCorpus = process.env.HYPHOS_CORPUS;
    const prevProfiles = process.env.HYPHOS_PROFILES;
    process.env.HYPHOS_CORPUS = outDir(dir);
    process.env.HYPHOS_PROFILES = profiles;
    try {
      expect(runFingerprint()).toBe(0);
      for (const bucket of ["email-ref", "chat-ref", "editorial"]) {
        expect(
          fs.existsSync(path.join(profiles, bucket, "fingerprint.json")),
        ).toBe(true);
      }
    } finally {
      if (prevCorpus === undefined) delete process.env.HYPHOS_CORPUS;
      else process.env.HYPHOS_CORPUS = prevCorpus;
      if (prevProfiles === undefined) delete process.env.HYPHOS_PROFILES;
      else process.env.HYPHOS_PROFILES = prevProfiles;
      fs.rmSync(profiles, { recursive: true, force: true });
    }
  });

  // Unix owner-only modes have no Windows equivalent (chmod maps to the
  // read-only bit at best), so the mode assertions run on Unix alone.
  it.skipIf(process.platform === "win32")(
    "writes owner-only output: a 0700 directory and 0600 files",
    () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
      writeJsonl(dir, "email-sent.jsonl", [
        rec({ ts: "2019-01-01", text: "private writing" }),
      ]);
      expect(run(dir)).toBe(0);
      expect(fs.statSync(outDir(dir)).mode & 0o777).toBe(0o700);
      for (const name of [
        OUT.email,
        OUT.chat,
        OUT.essay,
        "provenance.json",
        "PROVENANCE.md",
      ]) {
        expect(fs.statSync(path.join(outDir(dir), name)).mode & 0o777).toBe(
          0o600,
        );
      }
      // A pre-existing loose build is tightened by the rebuild.
      fs.chmodSync(outDir(dir), 0o755);
      fs.chmodSync(path.join(outDir(dir), OUT.email), 0o644);
      expect(run(dir)).toBe(0);
      expect(fs.statSync(outDir(dir)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(outDir(dir), OUT.email)).mode & 0o777).toBe(
        0o600,
      );
    },
  );

  it("leaves no staging or previous-build siblings behind", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2019-01-01", text: "once" }),
    ]);
    expect(run(dir)).toBe(0);
    expect(run(dir)).toBe(0);
    expect(
      fs.readdirSync(dir).filter((f) => f.startsWith("reference-")),
    ).toEqual(["reference-pre-agent"]);
  });

  it("aborts on an unreadable source, naming it, and preserves the previous build", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2019-01-01", text: "first build" }),
    ]);
    expect(run(dir)).toBe(0);
    const before = fs.readFileSync(
      path.join(outDir(dir), "provenance.json"),
      "utf8",
    );

    // A source that cannot be read whatever the runner's privileges: a
    // mode-000 file is still readable by root, so the rebuild would succeed
    // exactly where the test asserts failure. A directory in the source's
    // place fails to read for every user.
    const source = path.join(dir, "email-sent.jsonl");
    fs.rmSync(source);
    fs.mkdirSync(source);
    try {
      const { code, stderr } = runCapturing(dir);
      expect(code).toBe(1);
      expect(stderr).toContain("email-sent.jsonl");
      expect(
        fs.readFileSync(path.join(outDir(dir), "provenance.json"), "utf8"),
      ).toBe(before);
      expect(readLines(dir, OUT.email).map((o) => o.text)).toEqual([
        "first build",
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never replaces an existing build with an empty discovery", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2019-01-01", text: "the one record" }),
    ]);
    expect(run(dir)).toBe(0);
    const before = fs.readFileSync(
      path.join(outDir(dir), "provenance.json"),
      "utf8",
    );

    // The sole source moved aside: rebuilding from nothing would publish an
    // empty corpus over a real one — operator error, not a rebuild.
    fs.rmSync(path.join(dir, "email-sent.jsonl"));
    const { code, stderr } = runCapturing(dir);
    expect(code).toBe(1);
    expect(stderr).toContain("no source files discovered");
    expect(
      fs.readFileSync(path.join(outDir(dir), "provenance.json"), "utf8"),
    ).toBe(before);
    expect(readLines(dir, OUT.email).map((o) => o.text)).toEqual([
      "the one record",
    ]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("never replaces an existing build with zero-byte source files", () => {
    // An ingest that found nothing writes an empty output; counting that
    // file as discovery used to pass the guard and publish empty registers
    // over a populated build.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2019-01-01", text: "the one record" }),
    ]);
    expect(run(dir)).toBe(0);
    fs.writeFileSync(path.join(dir, "email-sent.jsonl"), "");
    const { code, stderr } = runCapturing(dir);
    expect(code).toBe(1);
    expect(stderr).toContain("no source files discovered");
    expect(readLines(dir, OUT.email).map((o) => o.text)).toEqual([
      "the one record",
    ]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("never replaces an existing build with sources that hold no valid record", () => {
    // A file of blank lines still has bytes and a truncated export still
    // has lines, so both passed the discovery guard — and the rebuild
    // published empty registers over a real build, reporting success.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2019-01-01", text: "the one record" }),
    ]);
    expect(run(dir)).toBe(0);
    const before = fs.readFileSync(
      path.join(outDir(dir), "provenance.json"),
      "utf8",
    );

    fs.writeFileSync(path.join(dir, "email-sent.jsonl"), "\n\n");
    let out = runCapturing(dir);
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("no valid records");

    fs.writeFileSync(
      path.join(dir, "email-sent.jsonl"),
      '{"ts": "2019-01-01", "text": "trunc',
    );
    out = runCapturing(dir);
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("no valid records");

    expect(
      fs.readFileSync(path.join(outDir(dir), "provenance.json"), "utf8"),
    ).toBe(before);
    expect(readLines(dir, OUT.email).map((o) => o.text)).toEqual([
      "the one record",
    ]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("restores the published build when the aside's marker cannot be written", () => {
    // The marker write on the moved-aside build sat outside the guarded
    // swap: with a read-only, unmarked previous build it failed after the
    // move-aside, and the only copy of the build stayed stranded under a
    // name whose marker (absent) recovery refuses to look at. The rollback
    // now puts the build back first.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2019-01-01", text: "first build" }),
    ]);
    expect(run(dir)).toBe(0);
    const before = fs.readFileSync(
      path.join(outDir(dir), "provenance.json"),
      "utf8",
    );
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2019-02-01", text: "second build" }),
    ]);
    // A previous build with no marker (as a pre-marker-era build carries
    // none): planting one needs to create the file, which a read-only
    // directory refuses.
    fs.rmSync(path.join(outDir(dir), ".hyphos-reference-run"));
    fs.chmodSync(outDir(dir), 0o555);
    try {
      const { code, stderr } = runCapturing(dir);
      expect(code).toBe(1);
      expect(stderr).toContain("rebuild failed");
      expect(
        fs.readFileSync(path.join(outDir(dir), "provenance.json"), "utf8"),
      ).toBe(before);
      expect(readLines(dir, OUT.email).map((o) => o.text)).toEqual([
        "first build",
      ]);
      // Nothing stranded: no staging or aside sibling survives the failure.
      expect(
        fs.readdirSync(dir).filter((f) => f.startsWith("reference-pre-agent.")),
      ).toEqual([]);
    } finally {
      fs.chmodSync(outDir(dir), 0o700);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("holds Teams-sourced rows to the reviewed set in every register's file", () => {
    // The authorship check ran only over chat-classified files, so a
    // chat:teams row riding in an email export passed unfiltered, against
    // the provenance's authorship claim.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({
        ts: "2021-01-01",
        source: "chat:teams",
        text: "teams row in mail clothing",
      }),
      rec({ ts: "2021-01-02", source: "email:work", text: "ordinary mail" }),
    ]);
    expect(run(dir)).toBe(0);
    expect(readLines(dir, OUT.email).map((o) => o.text)).toEqual([
      "ordinary mail",
    ]);
    expect(provenance(dir).registers[0].excluded.unreviewedTeams).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("excludes a row whose source is not a string instead of crashing fingerprinting", () => {
    // A numeric source passed every check here and the fingerprint stage
    // threw calling .split() on it; the reference build must not publish a
    // record that crashes the stage built on top of it.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2019-01-01", text: "good row" }),
      rec({ ts: "2019-01-02", source: 7, text: "numeric source row" }),
    ]);
    expect(run(dir)).toBe(0);
    expect(readLines(dir, OUT.email).map((o) => o.text)).toEqual(["good row"]);
    expect(provenance(dir).registers[0].excluded.malformed).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("recovers a build stranded mid-swap before deciding anything else", () => {
    // A crash between moving the published build aside and renaming the
    // staging directory in strands the only copy under .prev-<id>; the next
    // run recovers it first, so the empty-discovery guard protects it too.
    // The aside name must agree with the run marker inside it — that
    // agreement, not the marker alone, is what recovery accepts as this
    // stage's own directory.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2019-01-01", text: "stranded record" }),
    ]);
    expect(run(dir)).toBe(0);
    const id = fs
      .readFileSync(path.join(outDir(dir), ".hyphos-reference-run"), "utf8")
      .trim();
    fs.renameSync(
      outDir(dir),
      path.join(dir, `reference-pre-agent.prev-${id}`),
    );
    fs.rmSync(path.join(dir, "email-sent.jsonl"));
    const { code, stderr } = runCapturing(dir);
    expect(code).toBe(1);
    expect(stderr).toContain("no source files discovered");
    expect(readLines(dir, OUT.email).map((o) => o.text)).toEqual([
      "stranded record",
    ]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("sweeps only its own stale directories, never a user's backup", () => {
    // The crash-leftover sweep once matched by filename prefix alone, so a
    // manual backup sharing the naming scheme was deleted for being old.
    // Directories without the stage's run marker are never touched; a
    // COPIED build inherits the marker, so the sweep also demands that the
    // marker's content name the directory's own unique id. Marked,
    // name-agreeing directories older than an hour still are swept.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2019-01-01", text: "once" }),
    ]);
    expect(run(dir)).toBe(0);
    const old = new Date(Date.now() - 2 * 3600_000);

    const backup = path.join(dir, "reference-pre-agent.prev-manual-backup");
    fs.mkdirSync(backup);
    fs.writeFileSync(path.join(backup, "precious.jsonl"), "a manual backup\n");
    fs.utimesSync(backup, old, old);

    // A copied build: the copy inherits the run marker, whose content names
    // the ORIGINAL run's id — it disagrees with the copy's own name, which
    // is exactly the evidence that it is not this stage's directory.
    const copy = path.join(dir, "reference-pre-agent.prev-backup");
    fs.cpSync(outDir(dir), copy, { recursive: true });
    fs.utimesSync(copy, old, old);

    const stale = path.join(dir, "reference-pre-agent.staging-deadrun");
    fs.mkdirSync(stale);
    fs.writeFileSync(path.join(stale, ".hyphos-reference-run"), "deadrun\n");
    fs.utimesSync(stale, old, old);

    expect(run(dir)).toBe(0);
    expect(fs.readdirSync(backup)).toEqual(["precious.jsonl"]);
    expect(fs.existsSync(copy)).toBe(true);
    expect(fs.existsSync(stale)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("never captures a user's backup while recovering a stranded build", () => {
    // Recovery picks the newest MARKED aside directory only: a manual backup
    // that happens to share the naming scheme is not promoted to the
    // published build, and not touched either.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2019-01-01", text: "the stage's own build" }),
    ]);
    expect(run(dir)).toBe(0);
    const backup = path.join(dir, "reference-pre-agent.prev-manual-backup");
    fs.mkdirSync(backup);
    fs.writeFileSync(path.join(backup, "precious.jsonl"), "a manual backup\n");
    // No output directory at all: the stage's build was stranded mid-swap
    // (the aside name agrees with the marker inside it).
    const id = fs
      .readFileSync(path.join(outDir(dir), ".hyphos-reference-run"), "utf8")
      .trim();
    fs.renameSync(
      outDir(dir),
      path.join(dir, `reference-pre-agent.prev-${id}`),
    );
    expect(run(dir)).toBe(0);
    expect(readLines(dir, OUT.email).map((o) => o.text)).toEqual([
      "the stage's own build",
    ]);
    expect(fs.readdirSync(backup)).toEqual(["precious.jsonl"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("applies the same UTC rule to mail dates, offset-free included", () => {
    // Offset-free mail headers used to fall to the host's timezone (kept on
    // a UTC+2 host, cut on UTC) and impossible ones rolled over; both now
    // resolve exactly as ISO timestamps do.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "1 Jan 2023 00:30:00", text: "offset-free cut" }),
      rec({ ts: "Tue, 31 Dec 2022 19:30:00 -0500", text: "offset cut" }),
      rec({ ts: "Fri, 31 Feb 2021 10:00:00 +0000", text: "impossible" }),
      rec({ ts: "Fri, 01 Nov 2019 09:41:11 +0100", text: "mail kept" }),
    ]);
    expect(run(dir)).toBe(0);
    expect(readLines(dir, OUT.email).map((o) => o.text)).toEqual(["mail kept"]);
    const prov = provenance(dir);
    expect(prov.registers[0].excluded.dateCutoff).toBe(2);
    expect(prov.registers[0].excluded.undated).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("admits Teams rows only from the reviewed set, whatever the filename", () => {
    // A chat file named anything at all can carry rows whose source names
    // teams; with the reviewed set file absent, such rows are excluded and
    // counted rather than entering the build.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "chat-archive.jsonl", [
      rec({
        ts: "2021-01-01",
        source: "chat:teams",
        text: "teams row in another file",
      }),
      rec({
        ts: "2021-01-02",
        source: "chat:facebook",
        text: "ordinary chat row",
      }),
    ]);
    expect(run(dir)).toBe(0);
    const chat = readLines(dir, OUT.chat);
    expect(chat.map((o) => o.text)).toEqual(["ordinary chat row"]);
    const prov = provenance(dir);
    expect(prov.registers[1].excluded.unreviewedTeams).toBe(1);
    expect(prov.exclusionRule[6]).toContain("was absent");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("splits an untagged mixed-language record into tagged chunks", () => {
    // Whole-text classification tagged a mixed record with its majority
    // language and let the minority's vocabulary ride along; the per-
    // paragraph split (the one the ingests apply) tags each chunk with the
    // language it is written in.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    const greek =
      "πρέπει να δούμε το θέμα ξανά και να αποφασίσουμε τι θα κάνουμε με το " +
      "σχέδιο που συζητήσαμε χθες το βράδυ για την επόμενη χρονιά ώστε να " +
      "είμαστε έτοιμοι για ό,τι ακολουθεί";
    const english =
      "the release went out this morning and the checks are green so far " +
      "today across every environment we watch";
    writeJsonl(dir, "tagged.jsonl", [
      JSON.stringify({
        ts: "2019-01-01",
        register: "editorial",
        words: 45,
        text: english + "\n\n" + greek,
      }),
    ]);
    expect(run(dir)).toBe(0);
    const essay = readLines(dir, OUT.essay);
    expect(essay).toHaveLength(2);
    expect(essay[0]!.lang).toBe("en");
    expect(essay[0]!.text).toBe(english);
    expect(essay[1]!.lang).toBe("el");
    expect(essay[1]!.text).toBe(greek);
    expect(essay[0]!.words).toBe(String(essay[0]!.text).split(/\s+/).length);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("replaces the previous build whole: registers and provenance describe one run", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2019-01-01", text: "first record of the first build" }),
      rec({ ts: "2019-02-01", text: "second record of the first build" }),
    ]);
    expect(run(dir)).toBe(0);
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2019-03-01", text: "the only record of the second build" }),
    ]);
    expect(run(dir)).toBe(0);

    // A manifest from one run beside another run's files is the corruption
    // overlap used to produce; a sequential rebuild must be consistent too.
    expect(readLines(dir, OUT.email).map((o) => o.text)).toEqual([
      "the only record of the second build",
    ]);
    const prov = provenance(dir);
    expect(prov.registers[0].kept).toBe(1);
    expect(prov.registers[0].sources).toEqual([
      { file: "email-sent.jsonl", kept: 1 },
    ]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("recovers a marked build orphaned by the old swap; foreign fixed-name siblings stay", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2019-01-01", text: "once" }),
    ]);
    expect(run(dir)).toBe(0);

    // Reproduce the old scheme's failure shape: the published directory
    // (which carries the run marker) stranded in the fixed-name .prev, no
    // output in place. The next rebuild recovers it. A fixed-name .staging
    // with no marker is indistinguishable from a manual backup — an old
    // rebuild deleted exactly that — so it is left exactly where it is.
    fs.renameSync(outDir(dir), path.join(dir, "reference-pre-agent.prev"));
    const foreign = path.join(dir, "reference-pre-agent.staging");
    fs.mkdirSync(foreign);
    fs.writeFileSync(path.join(foreign, "precious.jsonl"), "not hyphos's\n");
    expect(run(dir)).toBe(0);
    expect(readLines(dir, OUT.email).map((o) => o.text)).toEqual(["once"]);
    expect(fs.existsSync(foreign)).toBe(true);
    expect(fs.readdirSync(foreign)).toEqual(["precious.jsonl"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reads an offset-less timestamp as UTC and refuses impossible calendar dates", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      // No offset: read as UTC, so the cutoff decides the same way on every
      // host — on a UTC+2 host a local reading puts this before 2023.
      rec({ ts: "2023-01-01T00:30:00", text: "utc midnight cut" }),
      rec({ ts: "2022-01-01T00:30:00", text: "utc midnight kept" }),
      // February 31st rolls to March 3 when parsed naively; it is no day.
      rec({ ts: "2022-02-31", text: "impossible day" }),
    ]);
    expect(run(dir)).toBe(0);
    expect(readLines(dir, OUT.email).map((o) => o.text)).toEqual([
      "utc midnight kept",
    ]);
    const prov = provenance(dir);
    expect(prov.registers[0].excluded.dateCutoff).toBe(1);
    expect(prov.registers[0].excluded.undated).toBe(1);
    expect(prov.registers[0].dateRange).toEqual({
      min: "2022-01-01",
      max: "2022-01-01",
    });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("excludes a row whose text is not a string instead of publishing it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2019-01-01", text: "good row" }),
      rec({ ts: "2019-01-02", text: null }),
    ]);
    expect(run(dir)).toBe(0);
    // A null text used to be coerced for every check but published as null,
    // and the fingerprint stage threw on it; it counts malformed here.
    expect(readLines(dir, OUT.email).map((o) => o.text)).toEqual(["good row"]);
    expect(provenance(dir).registers[0].excluded.malformed).toBe(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("records which chat authorship check applied, reviewed set or not", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "chat-other.jsonl", [
      rec({ ts: "2021-01-01", source: "chat:facebook", text: "facebook row" }),
    ]);
    expect(run(dir)).toBe(0);
    // No reviewed set exists, and an ordinary chat export filled the chat
    // register alone: the provenance must not claim a reviewed owner-only
    // set for material no review ever saw.
    const absent = provenance(dir).exclusionRule[6];
    expect(absent).toContain("teams-review/voice.jsonl");
    expect(absent).toContain("was absent");

    fs.mkdirSync(path.join(dir, "teams-review"));
    writeJsonl(path.join(dir, "teams-review"), "voice.jsonl", [
      rec({ ts: "2021-02-01", source: "chat:teams", text: "reviewed row" }),
    ]);
    expect(run(dir)).toBe(0);
    expect(provenance(dir).exclusionRule[6]).toContain(
      "reviewed owner-only set",
    );
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("states the output's permission guarantee in the provenance", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2019-01-01", text: "private writing" }),
    ]);
    expect(run(dir)).toBe(0);
    const prov = provenance(dir);
    if (process.platform === "win32") {
      expect(prov.permissions).toContain("inherit");
    } else {
      expect(prov.permissions).toContain("0700");
      expect(prov.permissions).toContain("0600");
    }
    const md = fs.readFileSync(path.join(outDir(dir), "PROVENANCE.md"), "utf8");
    expect(md).toContain(`Permissions: ${prov.permissions}`);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("honors a --year override for the cutoff, in both spellings", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2019-01-01", text: "kept" }),
      rec({ ts: "2020-06-01", text: "cut by override" }),
    ]);
    expect(run(dir, ["--year", "2020"])).toBe(0);
    expect(readLines(dir, OUT.email).map((o) => o.text)).toEqual(["kept"]);
    expect(provenance(dir).cutoff).toBe(2020);

    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir2, "email-sent.jsonl", [
      rec({ ts: "2019-01-01", text: "kept" }),
      rec({ ts: "2020-06-01", text: "cut by override" }),
    ]);
    expect(run(dir2, ["--year=2020"])).toBe(0);
    expect(readLines(dir2, OUT.email).map((o) => o.text)).toEqual(["kept"]);
    expect(provenance(dir2).cutoff).toBe(2020);
  });

  it("refuses an empty --year without building anything", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    expect(run(dir, ["--year", "whenever"])).toBe(2);
    expect(fs.existsSync(outDir(dir))).toBe(false);
  });

  it("refuses an unrecognized argument instead of ignoring it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2020-06-01", text: "would be rebuilt wrong" }),
    ]);
    // A silently ignored --year once rebuilt a 2020-cut corpus at 2023.
    const { code, stderr } = runCapturing(dir, ["--year=2020", "--wat"]);
    expect(code).toBe(2);
    expect(stderr).toContain("--wat");
    expect(fs.existsSync(outDir(dir))).toBe(false);
  });

  it("prints help and builds nothing for --help", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-reference-"));
    writeJsonl(dir, "email-sent.jsonl", [
      rec({ ts: "2019-01-01", text: "must stay unbuilt" }),
    ]);
    const outs: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    (process.stdout as { write: unknown }).write = (s: unknown) => {
      outs.push(String(s));
      return true;
    };
    try {
      expect(run(dir, ["--help"])).toBe(0);
    } finally {
      (process.stdout as { write: unknown }).write = orig;
    }
    expect(outs.join("")).toContain("--year");
    expect(fs.existsSync(outDir(dir))).toBe(false);
  });

  it("reports a missing corpus dir instead of throwing", () => {
    process.env.HYPHOS_CORPUS = path.join(
      os.tmpdir(),
      "hyphos-reference-absent",
    );
    expect(runReference([])).toBe(1);
  });
});
