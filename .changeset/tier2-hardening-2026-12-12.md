---
"hyphos": patch
---

Fix: hardening across the reference rebuild, the dedupe pass and the
claude backend's scratch directory. Cleanup after a rebuild only deletes
directories the stage itself created (they carry a
run-marker file; a manual backup sharing the filename prefix was deleted
for being over an hour old), and a build stranded mid-swap under
`.prev-<id>` is recovered before anything else runs. A zero-byte source
file no longer passes for discovery, so an empty ingest cannot replace a
populated build with empty registers. Mail dates now resolve through the
same UTC rule as ISO timestamps — validated as calendar dates, offset-free
headers read as UTC rather than host-local time — and the dedupe pass and
the fingerprint period split read filing years through the same day
resolver, so a resend whose UTC day falls in a later filing year can no
longer displace the earlier original the reference stage accepts; a copy
carrying the AI marker likewise loses to a clean copy of the same
composition. Chat rows sourced from a teams export are read only from its
reviewed set file (teams-review/voice.jsonl), and counted as
`unreviewed-teams` when they arrive anywhere else. Untagged records are split
per paragraph before tagging, so a mixed record's minority language no
longer rides along in the majority's vocabulary profile; a register that
turns rhythm-only has its stale fingerprint withdrawn instead of staying
scoreable. The dedupe pass no longer overflows or reorders on six-figure
inputs. The `claude` backend's scratch override is pinned to the
directory that was validated (resolved, not re-derived through the
override entry), and its Unix ownership/mode checks are skipped on
Windows, where they cannot establish anything.
