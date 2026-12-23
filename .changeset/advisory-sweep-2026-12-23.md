---
"hyphos": patch
---

Dependency advisory sweep: `mailparser` is removed from the dependencies.
Nothing in this package loaded it. The email ingest stage parses MIME itself
and decodes charsets through `iconv-lite`, a direct dependency; `mailparser`
stayed in the manifest as the package `iconv-lite` once came from, with its
types package beside it. It was also the only road into `domutils`
(`mailparser` → `html-to-text` → `htmlparser2` → `domutils`), where two
high-severity advisories landed on 2026-12-22: excessive CPU use in
`removeSubsets()` on many nodes from deeply nested or wide documents
(GHSA-42h4-gpjh-8xhf) and media objects multiplying in `getFeed()` for nested
feed items (GHSA-67qx-9g9r-35qr). Neither function sits on this package's
code path.

The fix is in `domutils` 4.1.0, which no release of `mailparser` reaches.
Every one up to 3.15.9, the latest, pins `html-to-text` 10.0.1, whose
`htmlparser2 ^10.1.0` leads to `domutils ^3.2.2`, and no 3.x release of
`domutils` is patched. `npm audit` names `mailparser` 3.15.9 as the fix, but
resolving it keeps `domutils` 3.2.2 in the tree and the advisory on the
report.

Removing the dependency removes the whole chain with it: `domutils`,
`htmlparser2`, `html-to-text`, `nodemailer` and their advisories, the
nodemailer addressparser rows included. The runtime tree is back to packages
whose declared Node floor sits inside the advertised `>=18.17`; the removed
chain required Node 20.19 or newer.

Unchanged by this sweep: vitest and `@vitest/mocker` (moderate, dev-only),
the semver range-parsing ReDoS row (moderate), and tsup's nested esbuild at
0.27.7 (low; within tsup's band the only offered fix is a downgrade below
the vulnerable range).
