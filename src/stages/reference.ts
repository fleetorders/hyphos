/**
 * Stage — rebuild a pre-agent-era reference corpus, with provenance.
 *
 * Profiles built from recent text learn the drafting agent's habits as the
 * author's: a large share of recent long-form prose arrives pre-drafted by an
 * LLM and is sent from the author's own accounts, and a voice learned from it
 * speaks in the agent's register, not the author's. The remedy is a reference
 * corpus drawn only from material dated before the agent era — writing that
 * cannot have been agent-drafted — with the exclusion applied AND recorded, so
 * anything built on it can state what it stands on.
 *
 * Sources (read from the corpus dir):
 * - email — every top-level `email-*.jsonl`, the mail ingest output. The
 *   ingest enforces authorship: only messages from the dominant From address
 *   of each mailbox survive, so "Sent" exports carrying whole threads do not
 *   leak other people's writing.
 * - chat — `teams-review/voice.jsonl` when present: the reviewed, owner-only
 *   chat set. The raw `chat-teams.jsonl` it was reviewed from is NEVER a
 *   source, reviewed set or not: unreviewed, it carries other participants'
 *   writing, and the provenance would still claim an owner-only set. Every
 *   other top-level `chat-*.jsonl` is read alongside the reviewed set.
 * - essay — records the tag and salvage stages marked `editorial`, from
 *   `tagged.jsonl` / `salvaged.jsonl`.
 *
 * The exclusion rule, each part counted and written into the provenance:
 * 1. date cutoff — records whose calendar day falls in the cutoff year (2023)
 *    or later are the agent era and are excluded. The day is the UTC day the
 *    provenance's date range reports, so one interpretation of the timestamp
 *    feeds both the cutoff and the range: a record can never pass the cutoff
 *    and then show up in its own provenance as agent-era.
 * 2. undated — a record whose timestamp resolves to no calendar day cannot
 *    prove its provenance, so it is excluded rather than trusted.
 * 3. ai-marker — a text carrying an em-dash is pasted or AI-influenced text
 *    riding in a human-authored file (the curate stage's marker). Curated
 *    sources should carry none; the rule is re-applied here because the
 *    reference corpus is the last line of defense before the fingerprints.
 * 4. duplicates — near-duplicate compositions (one letter sent five times, a
 *    draft quoted back, the same letter filed in two exports) are reduced to
 *    the fullest copy by the shared dedupe pass, which runs over the whole
 *    register rather than one file at a time, so a copy filed twice in
 *    different exports speaks once too.
 * 5. authorship — enforced upstream, asserted here: mail keeps only the
 *    dominant sender; the Teams voice set is owner-only, with third-party
 *    rows held back by its review pass. Teams-sourced rows are admissible
 *    only from the reviewed set, whatever register's file they arrive in;
 *    anywhere else they are excluded and counted as unreviewed-teams. The
 *    provenance records which chat authorship check actually applied — it
 *    never claims a reviewed set a build was made without.
 *
 * Non-English records are kept and language-tagged: per the engine's language
 * invariant they contribute rhythm and register signal only, never vocabulary.
 * A record arriving without a `lang` tag is tagged here before it is written,
 * so nothing leaves the stage without the tag downstream consumers need to
 * keep it out of vocabulary work. Untagged records are split per paragraph
 * (the same split the ingests apply), so a mixed record's minority language
 * is tagged as its own chunk instead of riding along in the majority's.
 *
 * Writes `<corpus>/reference-pre-agent/`: `email-reference.jsonl` and
 * `chat-reference.jsonl` (the `email-` / `chat-` prefixes the fingerprint
 * stage reads, so pointing `HYPHOS_CORPUS` at this directory makes
 * `fingerprint` profile the reference corpus directly) and `tagged.jsonl`
 * (the essay register, under the register-row name `fingerprint` reads);
 * one file per register is created even when empty, so a register's absence
 * is visible as an empty file beside the provenance that explains it, plus
 * `provenance.json` and a human-readable `PROVENANCE.md`. Everything is
 * staged in a private per-run sibling directory and swapped in only after
 * every register has succeeded, so a failed rebuild never leaves register
 * files and provenance describing different runs — and two overlapping
 * rebuilds can never publish one run's manifest beside another run's files.
 * An empty discovery never replaces an existing build, a zero-byte source
 * file is no discovery at all, and a discovery in which not one line parses
 * as a valid record (a truncated export, a file of blank lines) is treated
 * the same way. Every directory the stage creates carries a run-marker file
 * whose content names the directory's own unique id; name and marker in
 * agreement are the only evidence cleanup and crash recovery accept that a
 * sibling directory is this stage's own — a marker alone is not, because a
 * copied build inherits it. The
 * directory and files are owner-only on Unix (0700 / 0600), because they
 * carry the user's private writing; Windows does not apply Unix modes, and
 * the provenance says so rather than claiming a guarantee the platform does
 * not have. Stdout is aggregates only — counts and date ranges, never
 * record text.
 */
import fs from "node:fs";
import path from "node:path";
import { corpusDir } from "../lib/paths.js";
import { dropNearDuplicates } from "../lib/dedupe.js";
import { splitByLang } from "../lib/lang.js";
import { recordDay, words as wordsOf } from "../lib/text.js";

/** The default first year of the agent era; the fingerprint stage splits here too. */
const DEFAULT_CUTOFF = 2023;
const OUT_DIR = "reference-pre-agent";
/**
 * Evidence that this stage created a sibling directory (staging, or a build
 * moved aside mid-swap). Cleanup and crash recovery only ever touch
 * directories carrying it — and only when its content names the directory's
 * own unique id: a user's manual backup that happens to share the naming
 * scheme is not this stage's to delete or capture, and a COPIED build
 * inherits the marker, so the marker alone is not proof.
 */
const RUN_MARKER = ".hyphos-reference-run";
/**
 * A staging or aside sibling this stage names uniquely: the id after the
 * `.staging-` / `.prev-` separator must equal the run marker's content for
 * recovery to adopt or the sweep to delete it. The fixed legacy names carry
 * no id and are never touched.
 */
const SIBLING_RE = new RegExp(`^${OUT_DIR}\\.(staging|prev)-(.+)$`);
/**
 * Fixed sibling names an earlier version staged under. A marked `.prev` is
 * recovered by a rebuild when no build exists; neither fixed name is ever
 * deleted — an unmarked one is indistinguishable from a manual backup, and
 * a marked one could be a copy of a build, neither of which is this
 * stage's to remove. The old `.staging` fixed name is simply never touched.
 */
const LEGACY_PREVIOUS = `${OUT_DIR}.prev`;
/** The output file for each register, named for what the fingerprint stage reads. */
const OUT_FILES: Record<string, string> = {
  email: "email-reference.jsonl",
  chat: "chat-reference.jsonl",
  essay: "tagged.jsonl",
};

interface RegisterTally {
  records: number;
  words: number;
  langs: Map<string, number>;
  min: string | null;
  max: string | null;
}

/** Per-cause exclusion counters, as the provenance reports them. */
interface Excluded {
  dateCutoff: number;
  undated: number;
  malformed: number;
  aiMarker: number;
  duplicates: number;
  duplicateWords: number;
  /** Teams-sourced chat rows read outside the reviewed owner-only set. */
  unreviewedTeams: number;
}

/** One surviving candidate row, carrying the file it came from for the provenance. */
interface Item {
  file: string;
  line: string;
  text: string;
  words: number;
}

function emptyTally(): RegisterTally {
  return { records: 0, words: 0, langs: new Map(), min: null, max: null };
}

function emptyExcluded(): Excluded {
  return {
    dateCutoff: 0,
    undated: 0,
    malformed: 0,
    aiMarker: 0,
    duplicates: 0,
    duplicateWords: 0,
    unreviewedTeams: 0,
  };
}

function bump(m: Map<string, number>, k: string): void {
  m.set(k, (m.get(k) ?? 0) + 1);
}

/**
 * Whether a sibling directory of the output is provably this stage's own:
 * the name carries a unique id, the directory carries the run marker, and
 * the marker's content names that same id. A manual copy of a build
 * (`reference-pre-agent.prev-backup`) inherits the original run's marker, so
 * its marker disagrees with its name — exactly the evidence that it is
 * someone else's directory. The fixed legacy names carry no id and are never
 * provably ours.
 */
function ownsSibling(corpus: string, name: string): boolean {
  const m = SIBLING_RE.exec(name);
  if (m === null) return false;
  const marker = path.join(corpus, name, RUN_MARKER);
  if (!fs.existsSync(marker)) return false;
  try {
    return fs.readFileSync(marker, "utf8").trim() === m[2];
  } catch {
    return false;
  }
}

/**
 * A file with no bytes is not a source: an ingest that found nothing writes
 * an empty output, and counting it as discovery let a rebuild replace a
 * populated build with empty registers. Missing entries count as empty too
 * (a file that vanished between listing and stat is not material either).
 */
function nonEmpty(p: string): boolean {
  const st = fs.statSync(p, { throwIfNoEntry: false });
  return st !== undefined && st.size > 0;
}

/**
 * The candidate sources for one register, resolved against the corpus dir.
 *
 * Chat prefers the reviewed owner-only voice set, and the raw teams output it
 * was reviewed from is never read: with the review absent it would pour
 * unreviewed, other-participant writing into a corpus whose provenance
 * claims an owner-only chat set, and with the review present it would count
 * every message twice. A zero-byte file is not a source at all (see
 * {@link nonEmpty}), so an empty ingest cannot pass for discovery.
 */
export function sourcesFor(corpus: string): {
  email: string[];
  chat: string[];
  essay: string[];
} {
  const listing = fs.existsSync(corpus) ? fs.readdirSync(corpus) : [];
  const top = (prefix: string): string[] =>
    listing
      .filter((f) => f.startsWith(prefix) && f.endsWith(".jsonl"))
      .sort()
      .map((f) => path.join(corpus, f))
      .filter(nonEmpty);

  const email = top("email-");
  const reviewed = path.join(corpus, "teams-review", "voice.jsonl");
  const chat = nonEmpty(reviewed)
    ? [reviewed, ...top("chat-").filter((f) => !f.endsWith("chat-teams.jsonl"))]
    : top("chat-").filter((f) => !f.endsWith("chat-teams.jsonl"));
  const essay = ["tagged.jsonl", "salvaged.jsonl"]
    .map((f) => path.join(corpus, f))
    .filter(nonEmpty);
  return { email, chat, essay };
}

/**
 * Whether a record's source names the Teams chat export, derived the same
 * way the fingerprint stage derives its bucket stems (account suffixed
 * exports collapse to the plain stem).
 */
function teamsSourced(o: Record<string, unknown>): boolean {
  const src = typeof o["source"] === "string" ? o["source"] : "";
  let stem = src.split(/:(.*)/s)[1] ?? "";
  if (stem.endsWith("-account")) stem = stem.slice(0, -8);
  return stem === "teams";
}

/**
 * One register's selection pass: keep the records that survive the exclusion
 * rule, written as jsonl lines, plus the tallies the provenance reports.
 * `filter` optionally narrows by record (the essay register reads only the
 * editorial-tagged rows of its sources). `reviewedChatPath`, when given, is
 * the ONLY file Teams-sourced rows may come from (the reviewed owner-only
 * set); rows naming any other source pass, and Teams-sourced rows anywhere
 * else are excluded and counted, so the manifest's authorship claim stays
 * true whatever a source file calls itself. `seen` counts structurally
 * valid input records before the exclusion rules apply, so a discovery
 * whose every line failed to parse is tellable from one whose records were
 * merely all excluded.
 *
 * The pass is pure — it writes nothing — so a failure anywhere in it (a
 * source that cannot be read, a row that cannot be parsed) aborts the whole
 * rebuild before any output file is touched. Dedupe runs once over the whole
 * register, not per file, so the same composition filed in two exports counts
 * once. Throws on a source that cannot be read, naming the file.
 */
function selectRegister(
  files: string[],
  cutoff: number,
  filter: ((o: Record<string, unknown>) => boolean) | null,
  reviewedChatPath?: string,
): {
  lines: string[];
  tally: RegisterTally;
  excluded: Excluded;
  keptPerFile: Map<string, number>;
  seen: number;
} {
  const items: Item[] = [];
  const excluded = emptyExcluded();
  let seen = 0;

  for (const f of files) {
    let raw: string;
    try {
      raw = fs.readFileSync(f, "utf8");
    } catch (e) {
      throw new Error(
        `cannot read source ${f} (${e instanceof Error ? e.message : String(e)})`,
      );
    }
    for (const line of raw.split("\n")) {
      if (line.length === 0) continue;
      let o: Record<string, unknown> | null = null;
      try {
        const parsed: unknown = JSON.parse(line);
        if (
          parsed !== null &&
          typeof parsed === "object" &&
          !Array.isArray(parsed)
        ) {
          o = parsed as Record<string, unknown>;
        }
      } catch {
        // counted below
      }
      if (o === null) {
        excluded.malformed++;
        continue;
      }
      if (filter && !filter(o)) continue;
      // A row whose text is not a string (null, a number, absent) is not a
      // record this stage can publish: coercing it left a `text: null` row
      // counted as retained that crashed the fingerprint stage later. It is
      // counted malformed, and the original line never leaves.
      const text = o["text"];
      if (typeof text !== "string") {
        excluded.malformed++;
        continue;
      }
      // Same for a source that is present but not a string: the fingerprint
      // stage splits `source` as a string, and a numeric source passed every
      // check here and crashed fingerprinting later. Absent is fine — the
      // ingests may omit it.
      if (o["source"] !== undefined && typeof o["source"] !== "string") {
        excluded.malformed++;
        continue;
      }
      seen++;
      if (
        reviewedChatPath !== undefined &&
        f !== reviewedChatPath &&
        teamsSourced(o)
      ) {
        excluded.unreviewedTeams++;
        continue;
      }
      const d = recordDay(o["ts"]);
      const y = d === null ? null : Number(d.slice(0, 4));
      if (y === null) {
        excluded.undated++;
        continue;
      }
      if (y >= cutoff) {
        excluded.dateCutoff++;
        continue;
      }
      if (text.includes("—")) {
        excluded.aiMarker++;
        continue;
      }
      // Nothing leaves the stage without the tag that keeps non-English
      // writing out of vocabulary work downstream. A row that arrived
      // untagged is split per paragraph, as the ingests split what they
      // write: whole-text classification tagged a mixed record with its
      // majority language and let the minority's vocabulary ride along.
      if (typeof o["lang"] !== "string") {
        for (const [lang, chunk] of splitByLang(text)) {
          const c = { ...o, text: chunk, lang, words: wordsOf(chunk).length };
          items.push({
            file: f,
            line: JSON.stringify(c),
            text: chunk,
            words: c.words,
          });
        }
      } else {
        items.push({
          file: f,
          line,
          text,
          words: Number(o["words"] ?? 0),
        });
      }
    }
  }

  const deduped = dropNearDuplicates(
    items,
    (it) => it.text,
    (it) => it.words,
  );
  excluded.duplicates += deduped.removed;
  excluded.duplicateWords += deduped.removedWords;

  const lines: string[] = [];
  const keptPerFile = new Map<string, number>();
  for (const it of deduped.kept) {
    lines.push(it.line);
    keptPerFile.set(it.file, (keptPerFile.get(it.file) ?? 0) + 1);
  }

  const tally = emptyTally();
  for (const line of lines) {
    const o = JSON.parse(line) as Record<string, unknown>;
    tally.records++;
    tally.words += Number(o["words"] ?? 0);
    if (typeof o["lang"] === "string") bump(tally.langs, o["lang"]);
    const d = recordDay(o["ts"]);
    if (d && (tally.min === null || d < tally.min)) tally.min = d;
    if (d && (tally.max === null || d > tally.max)) tally.max = d;
  }
  return { lines, tally, excluded, keptPerFile, seen };
}

/**
 * One register's provenance block, shared by both manifest shapes. Source
 * paths are relative to the corpus dir, so the manifest says `chat-teams.jsonl`
 * or `teams-review/voice.jsonl`, never an absolute machine path.
 */
function provenanceFor(
  corpus: string,
  name: string,
  files: string[],
  r: ReturnType<typeof selectRegister>,
): Record<string, unknown> {
  const langs: Record<string, number> = {};
  for (const [k, v] of [...r.tally.langs.entries()].sort()) langs[k] = v;
  const sources = files.map((f) => ({
    file: path.relative(corpus, f),
    kept: r.keptPerFile.get(f) ?? 0,
  }));
  return {
    register: name,
    sources,
    kept: r.tally.records,
    words: r.tally.words,
    dateRange: { min: r.tally.min, max: r.tally.max },
    langs,
    excluded: r.excluded,
  };
}

/**
 * Unix owner-only enforcement. Windows does not apply Unix modes (chmod maps
 * to the read-only bit at best), so there the files keep whatever access the
 * corpus directory passes down — the provenance says so instead of claiming
 * a guarantee the platform does not have.
 */
const POSIX = process.platform !== "win32";

/** Write a file owner-only, tightening the mode of a file that already exists. */
function writePrivate(file: string, data: string): void {
  fs.writeFileSync(file, data, { mode: 0o600 });
  if (POSIX) fs.chmodSync(file, 0o600);
}

const USAGE = [
  "usage: hyphos reference [--year YYYY]",
  "",
  "Rebuild the pre-agent-era reference corpus from the corpus dir, with",
  "provenance. Records dated in the agent era (the cutoff year, 2023 by",
  "default) or later, undated records, AI-marked texts and duplicate",
  "compositions are excluded; every exclusion is counted in the provenance.",
  "",
  "  --year YYYY   first year of the agent era (default 2023)",
  "  --help        print this help",
  "",
  "The corpus dir comes from the environment (HYPHOS_CORPUS, else the",
  "package's corpus/). Output lands in <corpus>/reference-pre-agent/,",
  "owner-only on Unix, in the file names the fingerprint stage reads — point",
  "HYPHOS_CORPUS at that directory to profile the reference corpus.",
];

/**
 * Stage entry point. `--year YYYY` (or `--year=YYYY`) overrides the agent-era
 * cutoff; corpus paths come from the environment (see paths.ts). Any other
 * argument is refused rather than silently ignored — a stage that rebuilds a
 * corpus must not run on a misunderstood command line.
 */
export function runReference(argv: string[]): number {
  let cutoff = DEFAULT_CUTOFF;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") {
      for (const l of USAGE) process.stdout.write(l + "\n");
      return 0;
    }
    if (a === "--year" || a.startsWith("--year=")) {
      const v = a === "--year" ? argv[++i] : a.slice("--year=".length);
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1000 || n > 9999) {
        process.stderr.write(`--year wants a four-digit year, not '${v}'\n`);
        return 2;
      }
      cutoff = n;
      continue;
    }
    process.stderr.write(`unrecognized argument '${a}' — see --help\n`);
    return 2;
  }

  const corpus = corpusDir();
  if (!fs.existsSync(corpus)) {
    process.stderr.write("no corpus dir — nothing to rebuild from\n");
    return 1;
  }

  // Recover a stranded build before anything else, so the empty-discovery
  // guard below protects it too. The unique-name swap can strand one in
  // `.prev-<id>` when a crash lands between moving the published build aside
  // and renaming the staging directory in; only directories whose name and
  // run marker agree are candidates (see ownsSibling) — a user's manual
  // backup or a copied build that happens to share the naming scheme is not
  // this stage's to capture. The old fixed-name `.prev` is adopted only when
  // it carries the marker and no build exists; neither fixed legacy name is
  // ever deleted, because an unmarked one is indistinguishable from a
  // manual backup and a marked one could be a copy of a build.
  const out = path.join(corpus, OUT_DIR);
  if (!fs.existsSync(out)) {
    const legacy = path.join(corpus, LEGACY_PREVIOUS);
    if (fs.existsSync(path.join(legacy, RUN_MARKER))) {
      fs.renameSync(legacy, out);
    } else {
      let best: { name: string; mtime: number } | null = null;
      for (const f of fs.readdirSync(corpus)) {
        if (!f.startsWith(`${OUT_DIR}.prev-`)) continue;
        if (!ownsSibling(corpus, f)) continue;
        const st = fs.statSync(path.join(corpus, f), {
          throwIfNoEntry: false,
        });
        if (st === undefined) continue;
        if (best === null || st.mtimeMs > best.mtime)
          best = { name: f, mtime: st.mtimeMs };
      }
      if (best !== null) fs.renameSync(path.join(corpus, best.name), out);
    }
  }

  const { email, chat, essay } = sourcesFor(corpus);
  // An empty discovery is nearly always operator error — the wrong corpus
  // dir, the sources moved aside, an ingest that wrote nothing — and
  // rebuilding from it would replace a real build with empty registers, so
  // an existing build is never replaced by nothing. A zero-byte source file
  // is not discovery (see sourcesFor), and neither is a corpus left with no
  // source at all. A first build into an empty corpus stays allowed: the
  // empty registers then document that there was nothing to find.
  if (email.length + chat.length + essay.length === 0 && fs.existsSync(out)) {
    process.stderr.write(
      `reference: no source files discovered under ${corpus} — an existing reference build is never replaced by an empty discovery; nothing written\n`,
    );
    return 1;
  }
  const reviewedVoice = path.join(corpus, "teams-review", "voice.jsonl");
  const reviewedChatSetPresent = chat.includes(reviewedVoice);
  if (
    !reviewedChatSetPresent &&
    fs.existsSync(path.join(corpus, "chat-teams.jsonl"))
  ) {
    process.stdout.write(
      "chat: skipped chat-teams.jsonl — no reviewed owner-only set " +
        "(teams-review/voice.jsonl); the raw export is never a reference source\n",
    );
  }
  const editorial = (o: Record<string, unknown>): boolean =>
    o["register"] === "editorial";

  // Teams-sourced rows are admissible only from the reviewed owner-only set,
  // in EVERY register's files — not chat files alone. With that set absent,
  // no file is the reviewed one, so such rows are excluded wherever they
  // appear (counted, never silently dropped).
  const reviewedChatPath = reviewedChatSetPresent ? reviewedVoice : "";
  const registers = [
    { name: "email", files: email, filter: null, reviewed: reviewedChatPath },
    {
      name: "chat",
      files: chat,
      filter: null,
      reviewed: reviewedChatPath,
    },
    {
      name: "essay",
      files: essay,
      filter: editorial,
      reviewed: reviewedChatPath,
    },
  ];

  // Select every register before touching any output: the pass is pure, so a
  // failure here leaves the previous build exactly as it was.
  const built: {
    name: string;
    files: string[];
    r: ReturnType<typeof selectRegister>;
  }[] = [];
  try {
    for (const reg of registers) {
      built.push({
        ...reg,
        r: selectRegister(reg.files, cutoff, reg.filter, reg.reviewed),
      });
    }
  } catch (e) {
    process.stderr.write(
      `reference: rebuild aborted — nothing written; the previous build (if any) is untouched — ` +
        `${e instanceof Error ? e.message : String(e)}\n`,
    );
    return 1;
  }

  // Structurally valid input is the bar for replacing a build: a discovery
  // in which not one line parsed as a valid record (a truncated export, a
  // file of blank lines that still has bytes) is the same operator error as
  // no discovery at all — rebuilding from it would publish empty registers
  // over a real build and report success.
  if (fs.existsSync(out) && !built.some((b) => b.r.seen > 0)) {
    process.stderr.write(
      `reference: no valid records in the discovered sources under ${corpus} — ` +
        `an existing reference build is never replaced by a discovery with no valid records; nothing written\n`,
    );
    return 1;
  }

  for (const b of built) {
    const range =
      b.r.tally.min && b.r.tally.max
        ? `${b.r.tally.min}..${b.r.tally.max}`
        : "none";
    const note =
      b.r.tally.records === 0
        ? " — no pre-agent-era material in this corpus; the file is created empty"
        : "";
    process.stdout.write(
      `reference/${b.name}: kept ${b.r.tally.records} records, ${b.r.tally.words} words, dates ${range}${note}\n`,
    );
    process.stdout.write(
      `  excluded: date-cutoff ${b.r.excluded.dateCutoff}, undated ${b.r.excluded.undated}, malformed ${b.r.excluded.malformed}, ai-marker ${b.r.excluded.aiMarker}, unreviewed-teams ${b.r.excluded.unreviewedTeams}, duplicates ${b.r.excluded.duplicates} (${b.r.excluded.duplicateWords} words)\n`,
    );
  }

  const manifest = built.map((b) =>
    provenanceFor(corpus, b.name, b.files, b.r),
  );
  // The authorship line records the check that ACTUALLY applied to this
  // build: when the reviewed owner-only set is absent, the manifest must not
  // claim reviewed chat authorship for registers an ordinary chat export
  // filled on its own.
  const authorshipRule = reviewedChatSetPresent
    ? "authorship: enforced upstream — mail keeps only the dominant sender; chat comes from the reviewed owner-only set (teams-review/voice.jsonl) beside owner-authored chat exports, and the raw teams export is never a source"
    : "authorship: enforced upstream — mail keeps only the dominant sender; the reviewed owner-only chat set (teams-review/voice.jsonl) was absent from this build, so it carries no teams material and any chat records come from owner-authored exports alone; the raw teams export is never a source";
  const prov = {
    generated: new Date().toISOString(),
    cutoff,
    cutoffRationale:
      "records dated in the agent era or later are excluded; the year is read from the UTC calendar day the date range reports, so the cutoff and the reported range interpret every timestamp the same way (the default year matches the fingerprint stage's -pre2023/-recent split, which resolves years through the same day resolver); timestamps carrying no offset are read as UTC — ISO and RFC-5322 mail dates alike, so the same header decides the same way on every host — and an impossible calendar date resolves to no day",
    permissions: POSIX
      ? "owner-only (0700 directory, 0600 files)"
      : "Windows does not apply Unix owner-only modes; the files inherit the corpus directory's access list — restrict that folder",
    exclusionRule: [
      "date-cutoff: records dated in the agent era or later are excluded (the year of the UTC day this provenance's date range reports)",
      "undated: records whose timestamp resolves to no calendar day, or names an impossible one, are excluded — provenance needs a date",
      "malformed: lines that do not parse as a JSON object, whose text is not a string, or whose source is present but not a string, are excluded",
      "ai-marker: any text carrying an em-dash is excluded (pasted or AI-influenced text)",
      "unreviewed-teams: chat rows whose source names teams are admissible only from the reviewed owner-only set (teams-review/voice.jsonl); anywhere else they are excluded and counted, whatever the file is named",
      "duplicates: near-duplicate compositions are reduced to the fullest clean copy, across files",
      authorshipRule,
    ],
    languageRule:
      "non-English records are kept and language-tagged (tagged here when a source carried no tag); they contribute rhythm and register signal only, never vocabulary",
    registers: manifest,
  };

  // Stage everything in a PRIVATE sibling directory, then swap it in whole.
  // The staging name is unique per run (mkdtemp: fresh, 0700), so two
  // overlapping rebuilds never write into one another's staging — register
  // files and provenance always leave this machine as one run's directory,
  // renamed whole, and a manifest can never describe another run's files.
  // The published build is moved aside under a name unique to this run and
  // restored if the swap fails, so a half-finished rebuild never leaves the
  // corpus without its reference directory. Every directory this stage
  // creates carries the run marker naming its own unique id, and name and
  // marker in agreement are what later cleanup and crash recovery go by: a
  // sibling sharing the naming scheme without that agreement is someone
  // else's directory and is never touched.
  const staging = fs.mkdtempSync(path.join(corpus, `${OUT_DIR}.staging-`));
  const unique = path.basename(staging).slice(`${OUT_DIR}.staging-`.length);
  // The marker names the directory's own unique id, so a later recovery or
  // sweep can prove the directory is this stage's (a copied build inherits
  // the marker, and its content then disagrees with the copy's name).
  writePrivate(path.join(staging, RUN_MARKER), `${unique}\n`);
  const aside = path.join(corpus, `${OUT_DIR}.prev-${unique}`);
  try {
    for (const b of built) {
      writePrivate(
        path.join(staging, OUT_FILES[b.name]!),
        b.r.lines.map((l) => l + "\n").join(""),
      );
    }
    writePrivate(
      path.join(staging, "provenance.json"),
      JSON.stringify(prov, null, 1) + "\n",
    );
    writePrivate(path.join(staging, "PROVENANCE.md"), provenanceMarkdown(prov));

    if (fs.existsSync(out)) {
      fs.renameSync(out, aside);
      // The marker on the aside is (re)written to name the aside's own
      // unique id — a build first published before the marker existed
      // carries none, and a build published by an earlier run carries that
      // run's id — so the name and the marker agree however the build got
      // here. This write sits inside the guarded swap on purpose: when it
      // fails (a read-only directory), the rollback below puts the
      // published build back instead of stranding it under a name whose
      // marker disagrees — a stranded directory later recovery refuses to
      // look at.
      writePrivate(path.join(aside, RUN_MARKER), `${unique}\n`);
    }
    fs.renameSync(staging, out);
  } catch (e) {
    if (fs.existsSync(aside) && !fs.existsSync(out)) {
      // Put the published build back before failing — including the case
      // where planting its marker is what failed.
      try {
        fs.renameSync(aside, out);
      } catch {
        // the original error is the one to report
      }
    }
    fs.rmSync(staging, { recursive: true, force: true });
    process.stderr.write(
      `reference: rebuild failed — nothing published, the previous build is untouched — ` +
        `${e instanceof Error ? e.message : String(e)}\n`,
    );
    return 1;
  }
  try {
    fs.rmSync(aside, { recursive: true, force: true });
  } catch (e) {
    process.stderr.write(
      `reference: published the rebuild but could not clean up ${aside} — ` +
        `${e instanceof Error ? e.message : String(e)}\n`,
    );
  }

  // Sweep crash leftovers from earlier runs: unique-named staging/aside
  // directories a killed process never cleaned. Only directories whose name
  // and run marker agree (ownsSibling) are swept, and only those older than
  // an hour — a rebuild takes seconds, so anything younger is a live
  // concurrent run's private directory, and deleting it (or its aside, the
  // only copy of the build it moved out of the way) is exactly the
  // corruption the private names exist to prevent. The marker alone was the
  // evidence once, and it was not enough: this sweep deleted a user's manual
  // backup that happened to share the filename prefix, and a COPIED build
  // (which inherits the marker, whose content then names the original run)
  // would be just as dead.
  const HOUR_MS = 3600_000;
  for (const f of fs.readdirSync(corpus)) {
    if (!SIBLING_RE.test(f)) continue;
    if (!ownsSibling(corpus, f)) continue;
    const p = path.join(corpus, f);
    const st = fs.statSync(p, { throwIfNoEntry: false });
    if (st === undefined) continue;
    const age = Date.now() - st.mtimeMs;
    if (Number.isFinite(age) && age > HOUR_MS) {
      fs.rmSync(p, { recursive: true, force: true });
    }
  }

  process.stdout.write(`wrote ${out}\n`);
  return 0;
}

/** The same manifest, human-readable. Aggregates only, by contract. */
function provenanceMarkdown(prov: Record<string, unknown>): string {
  const out: string[] = [
    "# Reference corpus — pre-agent era (local-only)",
    "",
    `Generated ${prov["generated"]}. Cutoff: records before ${prov["cutoff"]} (the agent era; the year is read from the UTC day the date range reports).`,
    "",
    `Permissions: ${prov["permissions"]}.`,
    "",
    "## Exclusion rule",
    "",
  ];
  for (const rule of prov["exclusionRule"] as string[]) out.push(`- ${rule}`);
  out.push("", `Language: ${prov["languageRule"]}`, "", "## Registers", "");
  for (const reg of prov["registers"] as Record<string, unknown>[]) {
    const range = reg["dateRange"] as {
      min: string | null;
      max: string | null;
    };
    const excluded = reg["excluded"] as Excluded;
    const langs = Object.entries(reg["langs"] as Record<string, number>)
      .map(([k, v]) => `${k}: ${v}`)
      .join(", ");
    const sources = (reg["sources"] as Array<{ file: string; kept: number }>)
      .map((s) => `${s.file} (${s.kept})`)
      .join(", ");
    out.push(
      `### ${reg["register"]} — kept ${reg["kept"]} records, ${reg["words"]} words`,
    );
    out.push(
      `- dates: ${range.min ?? "none"} .. ${range.max ?? "none"}`,
      `- languages: ${langs || "none"}`,
      `- sources (kept per file): ${sources || "none"}`,
      `- excluded: date-cutoff ${excluded.dateCutoff}, undated ${excluded.undated}, malformed ${excluded.malformed}, ai-marker ${excluded.aiMarker}, unreviewed-teams ${excluded.unreviewedTeams}, duplicates ${excluded.duplicates} (${excluded.duplicateWords} words)`,
      "",
    );
  }
  return out.join("\n") + "\n";
}
