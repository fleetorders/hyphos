/**
 * Text primitives shared across stages. The regexes are deliberately not the
 * JS defaults:
 *
 * - Word tokenization uses `\p{L}\p{N}_` under the `u` flag, so a word is
 *   Unicode-aware (letters, numbers, underscore) rather than ASCII-only. This
 *   matters for Greek/greeklish rhythm counting.
 * - `demojibake` reverses a latin-1 mis-decoding of UTF-8 bytes, falling back
 *   to the original string when a character is outside latin-1 or the bytes
 *   are not valid UTF-8.
 */

const WORD_RE = /[\p{L}\p{N}_']+/gu;
const TYPO_RE = /[a-z']{4,14}/g;
const LATIN_LOWER_RE = /[a-z]+/g;

/** Unicode-aware word tokens (letters, numbers, underscore, apostrophe). */
export function words(t: string): string[] {
  return t.match(WORD_RE) ?? [];
}

/** ASCII typo-candidate tokens: 4–14 lowercase letters/apostrophes. */
export function typoTokens(t: string): string[] {
  return t.match(TYPO_RE) ?? [];
}

/** ASCII lowercase runs of the lowercased input. */
export function latinLowerWords(s: string): string[] {
  return s.toLowerCase().match(LATIN_LOWER_RE) ?? [];
}

/**
 * Sentence splitting: newlines are layout, not punctuation. A blank line is a
 * boundary; a single newline reads as a space. Split on `.!?` and the blank-line
 * marker, trimming and dropping empties.
 */
export function sentencesOf(text: string): string[] {
  let t = text.replace(/\n\s*\n/g, "¶"); // blank line → ¶
  t = t.replace(/\n/g, " ");
  return t
    .split(/[.!?¶]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

// The whitespace set for splitting and trimming: ASCII 0x09–0x0d, 0x1c–0x1f
// and 0x20, NEL 0x85, plus the Unicode White_Space characters — but NOT the
// BOM (0xFEFF), which JS `\s` wrongly includes. Keeping this set fixed keeps
// word counts stable.
const PY_WS =
  "\\t\\n\\x0b\\f\\r\\x1c\\x1d\\x1e\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const PY_WS_SPLIT = new RegExp(`[${PY_WS}]+`);
const PY_WS_TRIM = new RegExp(`^[${PY_WS}]+|[${PY_WS}]+$`, "g");

/** Split on runs of the whitespace set above, dropping empty pieces. */
export function whitespaceSplit(s: string): string[] {
  const t = s.replace(PY_WS_TRIM, "");
  return t.length === 0 ? [] : t.split(PY_WS_SPLIT);
}

/**
 * Undo Meta's mojibake: it writes UTF-8 bytes escaped as latin-1, so text
 * arrives double-encoded. Re-reads the code points as bytes and decodes them
 * as UTF-8, falling back to the original string when that is not possible.
 */
export function demojibake(s: string): string {
  // A code point above 0xFF cannot be a latin-1 byte — properly-encoded Greek
  // and emoji land here and are returned unchanged.
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c > 0xff) return s;
    bytes[i] = c;
  }
  // Node's UTF-8 decoder inserts U+FFFD for invalid bytes and never throws;
  // treat a replacement char as the decode having failed.
  const decoded = Buffer.from(bytes).toString("utf8");
  if (decoded.includes("�")) return s;
  return decoded;
}

/** Month names as RFC-5322 writes them, by three-letter prefix. */
const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

/**
 * Zone words RFC 5322 defines, in minutes east of UTC. A zone this table
 * does not name (including the obsolete single-letter military names, which
 * RFC 5322 itself declares unknowable) reads as UTC — never as host-local
 * time, which would make the resolved day depend on the machine.
 */
const ZONE_WORDS: Record<string, number> = {
  UT: 0,
  GMT: 0,
  Z: 0,
  EST: -300,
  EDT: -240,
  CST: -360,
  CDT: -300,
  MST: -420,
  MDT: -360,
  PST: -480,
  PDT: -420,
};

/** The last day of a month, so an impossible date can be rejected outright. */
function daysInMonth(y: number, mo: number): number {
  return new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * An RFC-5322 date-time ("Tue, 1 Jul 2008 12:00:00 +0300") as UTC
 * milliseconds, or null.
 *
 * The calendar is validated field by field — February 31st would roll over
 * to March inside Date, so it resolves to null, never to a mis-dated day.
 * A numeric zone offset is applied; a date carrying none (or an unrecognized
 * zone word, or an invalid offset like +0060) reads as UTC, so the same
 * header resolves to the same day on every host. A comment may follow the
 * zone per RFC 5322 ("+0300 (Athens)") and does not defeat the offset.
 */
export function parseRfc5322Date(s: string): number | null {
  const m =
    /^(?:[A-Za-z]{3,9},\s*)?(\d{1,2})\s+([A-Za-z]{3})[A-Za-z]*\s+(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s+(.*))?$/.exec(
      s.trim(),
    );
  if (!m) return null;
  const d = Number(m[1]);
  const mo = MONTHS[m[2]!.toLowerCase()];
  if (mo === undefined) return null;
  const y = Number(m[3]);
  if (d < 1 || d > daysInMonth(y, mo)) return null;
  const hh = Number(m[4]);
  const mi = Number(m[5]);
  const ss = m[6] === undefined ? 0 : Number(m[6]);
  if (hh > 23 || mi > 59 || ss > 59) return null;
  let offsetMin = 0;
  const zone = m[7] === undefined ? "" : m[7]!.trim();
  if (zone !== "") {
    // The zone is the first token of the trailing part: RFC 5322 lets a
    // comment follow it ("+0300 (Athens)"), and matching the whole tail made
    // such a header fall back to UTC — off by the real offset, which is
    // enough to move a record across a day boundary.
    const tok = zone.split(/\s+/)[0]!;
    const z = /^([+-])(\d{2}):?(\d{2})$/.exec(tok);
    if (z && Number(z[2]) <= 23 && Number(z[3]) <= 59) {
      offsetMin = Number(z[2]) * 60 + Number(z[3]);
      if (z[1] === "-") offsetMin = -offsetMin;
    } else {
      // An invalid numeric offset (+0060, hours beyond 23) is an unknowable
      // zone, not a real one to apply as garbage minutes: it reads as UTC
      // like any other unrecognized zone — deterministic on every host.
      offsetMin = ZONE_WORDS[tok.toUpperCase()] ?? 0;
    }
  }
  return Date.UTC(y, mo - 1, d, hh, mi, ss) - offsetMin * 60_000;
}

/**
 * The UTC calendar day a timestamp was written on, as `YYYY-MM-DD`, or null.
 *
 * One resolver for everything that decides by calendar day — the reference
 * stage's era cutoff and date range, the dedupe pass's filing-year
 * partitions, the fingerprint stage's period split — so two of them can
 * never disagree about which side of a boundary a record lands on:
 *
 * - epoch seconds and milliseconds read as UTC directly;
 * - an ISO timestamp is validated field by field (an impossible date would
 *   roll over inside Date, so it resolves to no day, never a mis-dated one);
 *   an ISO date naming no day resolves to the first of its month;
 * - an RFC-5322 date is parsed with the same calendar validation, its zone
 *   offset applied, and an offset-free date read as UTC — never host-local
 *   time, which made the same header land on different days on different
 *   machines;
 * - anything else resolves to no day: a timestamp this resolver cannot read
 *   deterministically is undated, not guessed at.
 */
export function recordDay(ts: unknown): string | null {
  const t = String(ts ?? "").trim();
  if (!t) return null;
  if (/^\d{10}$/.test(t)) return isoDay(Number(t) * 1000);
  if (/^\d{13}$/.test(t)) return isoDay(Number(t));
  const iso =
    /^(\d{4})-(\d{2})(?:-(\d{2}))?(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(
      t,
    );
  if (iso) {
    const y = Number(iso[1]);
    const mo = Number(iso[2]);
    if (mo < 1 || mo > 12) return null;
    const d = iso[3] === undefined ? 1 : Number(iso[3]);
    if (d < 1 || d > daysInMonth(y, mo)) return null;
    if (iso[4] !== undefined) {
      if (Number(iso[4]) > 23 || Number(iso[5]) > 59) return null;
      if (iso[6] !== undefined && Number(iso[6]) > 59) return null;
    }
    if (iso[7] === undefined || iso[7] === "Z") {
      // No offset (or Z): read as UTC — see the note above.
      return isoDay(
        Date.UTC(
          y,
          mo - 1,
          d,
          Number(iso[4] ?? 0),
          Number(iso[5] ?? 0),
          Number(iso[6] ?? 0),
        ),
      );
    }
    // An explicit offset: Date applies it, and the calendar check above has
    // already ruled out a rolled-over day.
    const p = new Date(t).getTime();
    return Number.isNaN(p) ? null : isoDay(p);
  }
  const mail = parseRfc5322Date(t);
  if (mail !== null) return isoDay(mail);
  return null;
}

/**
 * The year a record was written, whatever shape its timestamp arrived in.
 *
 * The sources write three timestamp shapes — ISO-8601, a bare four-digit
 * year, epoch seconds or milliseconds — and each must resolve to a year, or
 * the period split (`-pre2023` / `-recent`) never happens for that record
 * and the voice's drift over time stays invisible. Every shape resolves
 * through {@link recordDay}, so the year is the UTC calendar year — the same
 * one the reference stage's cutoff reads.
 */
export function recordYear(ts: string): number | null {
  const d = recordDay(ts);
  if (d !== null) return Number(d.slice(0, 4));
  // A bare four-digit year names no day, but it still names its year.
  const t = ts.trim();
  return /^\d{4}$/.test(t) ? Number(t) : null;
}
