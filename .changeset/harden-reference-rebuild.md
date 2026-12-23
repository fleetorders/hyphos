---
"hyphos": patch
---

Fix: near-duplicate removal keeps a copy filed in a different year. The
fullest-copy rule used to erase the earlier original of a composition
re-sent or quoted back longer in a later year, which silently starved
consumers that split a voice by era of exactly the older writing they
exist to collect. A composition may now speak once
per year it was filed in; within a year, still only the fullest copy
survives. Relatedly, the fingerprint stage now applies the language rule in
every register: a non-English mail row used to be dropped outright and a
non-English essay row used to reach the register's vocabulary profile;
both now land in the register's rhythm-only profile, as chat rows always
did, and rows arriving without a language tag are classified before the
split. The `claude` backend's scratch override (`HYPHOS_SCRATCH`) is
validated as a parent too: a group- or world-writable (or missing, or
non-directory) parent is refused, and a pre-existing permissive scratch
child is tightened to owner-only instead of trusted.
