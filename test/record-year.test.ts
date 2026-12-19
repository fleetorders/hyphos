import { describe, it, expect } from "vitest";
import { recordYear } from "../src/stages/fingerprint.js";
import { recordDay, parseRfc5322Date } from "../src/lib/text.js";

/**
 * A year must be readable from every timestamp shape the sources write, or the
 * period split (`-pre2023` / `-recent`) never happens for that source. These
 * cases pin each shape: RFC-5322 mail dates, epoch seconds and milliseconds
 * from chat exports, ISO-8601 from session transcripts. Every shape resolves
 * through the one UTC-day resolver, so the year a record files under is the
 * year the reference stage's cutoff reads — never a host-local reading.
 */

describe("the year of a record, whatever its timestamp shape", () => {
  it("reads an RFC-5322 date, as the mail ingest writes", () => {
    expect(recordYear("Thu, 13 Aug 2026 11:24:14 +0000")).toBe(2026);
  });

  it("reads epoch milliseconds, as the chat ingests write", () => {
    // 2021-02-05T15:34:13Z
    expect(recordYear("1612541653050")).toBe(2021);
  });

  it("reads epoch seconds too", () => {
    expect(recordYear("1612541653")).toBe(2021);
  });

  it("reads ISO-8601, as the session sources write", () => {
    expect(recordYear("2026-08-01T20:38:40.533Z")).toBe(2026);
    expect(recordYear("2024-05-06 07:08:09")).toBe(2024);
    expect(recordYear("2022-11")).toBe(2022);
  });

  it("reads the UTC year, not the timestamp's leading field", () => {
    // Dec 31 written at 19:30 -05:00 is Jan 1 UTC: the filing year is 2023,
    // whatever the string starts with. Deducing it any other way let a
    // same-string-year resend displace an earlier original and left the
    // reference stage holding only the copy its own cutoff rejects.
    expect(recordYear("2022-12-31T19:30:00-05:00")).toBe(2023);
    expect(recordDay("2022-12-31T19:30:00-05:00")).toBe("2023-01-01");
  });

  it("returns nothing for a timestamp it cannot read", () => {
    expect(recordYear("")).toBeNull();
    expect(recordYear("last tuesday")).toBeNull();
    expect(recordYear("12345")).toBeNull();
  });

  it("does not mistake a long digit run for a year", () => {
    // Nine digits is neither epoch seconds nor milliseconds.
    expect(recordYear("123456789")).toBeNull();
  });
});

describe("the UTC day a record was written on", () => {
  it("reads an offset-free mail header as UTC, not host-local time", () => {
    // On a UTC+2 host a local reading of this header lands on 2022-12-31;
    // the UTC rule keeps the cutoff decision identical on every machine.
    expect(recordDay("1 Jan 2023 00:30:00")).toBe("2023-01-01");
    expect(recordDay("Fri, 01 Nov 2019 09:41:11")).toBe("2019-11-01");
  });

  it("applies a mail header's numeric zone offset", () => {
    expect(recordDay("Tue, 31 Dec 2022 19:30:00 -0500")).toBe("2023-01-01");
    expect(recordDay("Tue, 31 Dec 2022 19:30:00 -05:00")).toBe("2023-01-01");
  });

  it("applies a mail offset followed by a comment, and refuses invalid ones", () => {
    // RFC 5322 allows a comment after the zone ("+0300 (Athens)"); matching
    // the whole trailing part made such a header fall back to UTC — off by
    // the offset, enough to move the record across a day boundary.
    expect(recordDay("Tue, 31 Dec 2022 01:30:00 +0300 (Athens)")).toBe(
      "2022-12-30",
    );
    // An invalid offset (minutes 60) is an unknowable zone, read as UTC —
    // never applied as garbage minutes that push the day over.
    expect(recordDay("Tue, 31 Dec 2022 23:30:00 -0060")).toBe("2022-12-31");
    expect(parseRfc5322Date("Tue, 31 Dec 2022 23:30:00 -0060")).toBe(
      parseRfc5322Date("Tue, 31 Dec 2022 23:30:00 +0000"),
    );
  });

  it("resolves RFC zone words, unknown ones as UTC", () => {
    expect(parseRfc5322Date("Thu, 13 Aug 2026 11:24:14 EST")).toBe(
      parseRfc5322Date("Thu, 13 Aug 2026 16:24:14 GMT"),
    );
    expect(recordDay("Thu, 13 Aug 2026 11:24:14 ZULU")).toBe("2026-08-13");
  });

  it("refuses an impossible mail calendar date instead of rolling it over", () => {
    // February 31st parses (and rolls to March 3) inside a naive Date; here
    // it is no day at all, so the record counts as undated.
    expect(recordDay("Sun, 31 Feb 2021 10:00:00 +0000")).toBeNull();
    expect(recordDay("0 Jan 2023 00:00:00")).toBeNull();
    expect(recordDay("32 Jan 2023 00:00:00")).toBeNull();
  });

  it("resolves an ISO date naming no day to the first of its month", () => {
    expect(recordDay("2022-11")).toBe("2022-11-01");
  });

  it("resolves epoch seconds and milliseconds as UTC", () => {
    // 1612541653 → 2021-02-05T15:34:13Z
    expect(recordDay(1612541653)).toBe("2021-02-05");
    expect(recordDay(1612541653050)).toBe("2021-02-05");
  });
});
