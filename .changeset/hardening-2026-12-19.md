---
"hyphos": patch
---

Fix: hardening across the reference rebuild, the fingerprint stage, the
language split, mail date parsing and the dedupe pass. Cleanup after a
rebuild and stranded-build recovery only touch sibling directories whose
name agrees with their run marker's content: a copied build inherits the
marker (its content names the original run), so manual backups and
copies sharing the naming scheme are never deleted or captured, and
unmarked fixed-name `.prev`/`.staging` siblings are never deleted at
all. Planting the moved-aside build's marker sits inside the guarded
swap, so a failure there rolls the published build back instead of
stranding its only copy where recovery refuses to look. A discovery in
which not one line parses as a valid record (a file of blank lines, a
truncated export) no longer replaces an existing build with empty
registers. Rows whose source names teams are held to the reviewed set
in every register's file, not chat-classified files alone, and a record
whose source is present but not a string counts as malformed instead of
crashing the fingerprint stage later. Stale-profile withdrawal in the
fingerprint stage moved out of the write loops, so a register whose
sources left the corpus, an obsolete `-recent` sub-bucket, a register
that turned non-English below the rhythm floor, and a typo catalog the
current corpus no longer backs all stop being scoreable. A minority-
language paragraph is split out as its own tagged chunk however short
it is, so its vocabulary cannot ride along into the majority language's
profile. A mail zone offset followed by an RFC 5322 comment is applied
instead of falling back to UTC, and an invalid offset such as `+0060`
reads as UTC instead of being applied as garbage minutes. A bare-year
timestamp files with the undated in the dedupe pass, so a longer
bare-year resend cannot displace a dated original. The `claude`
backend's scratch override is resolved once and that one directory is
both validated and used — an override ending in `symlink/..` used to
clear a different directory from the one the checks ran on. Tests with
Windows-incompatible expectations (Unix permission bits, resolved
symlink targets, forward-slash relative paths) are now platform-aware.
