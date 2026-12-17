---
"hyphos": patch
---

Dependency advisory sweep: vite 8.2.1 → 8.4.4 and launch-editor 2.14.1 →
2.14.2 (lockfile-only; both nested under vitest, dev-only), clearing the
critical-severity network-exposed dev-server remote code execution advisory
(GHSA-p4f5-76q4-ffq7) together with the adjacent vite 8.2.x rows (custom
middleware cross-origin script execution, `server.fs.allow` bypass by
system-matching paths, `?vite-wasm-instance` first-four-bytes leak) and the
launch-editor argument-handling highs in the same dev-server cluster.
Carries the matching transitive refresh: rolldown 1.2.4 → 1.5.1 with its
binding set, postcss 8.5.26 → 8.5.35, lightningcss 0.144.0 → 0.163.0. The
tree's other advisories are unchanged and previously adjudicated: vitest 4
major (@vitest/mocker file-read; the suite never starts the UI/API server),
the mailparser/nodemailer addressparser rows (in-range fix offered only via
a jump outside the pinned 3.9.32), and the semver range-parsing ReDoS row
(predates this sweep). tsup's nested esbuild stays at the adjudicated 0.27.7.
