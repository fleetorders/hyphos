import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { claudeScratchDir } from "../src/commands/rewrite.js";

/**
 * The claude backend runs from one fixed scratch directory instead of a fresh
 * temp folder per call: the harness files transcripts under a project folder
 * named after the working directory, so a per-call folder accumulated a new
 * project folder per call. The directory must also come back empty every
 * time — a leftover file could carry project instructions into the rewrite.
 * And the location is per-user: on Linux the system temp directory is shared
 * by every user on the machine, where a guessable fixed name could be
 * pre-created or symlinked by someone else.
 */

describe("claudeScratchDir", () => {
  /**
   * The scratch child under a validated override: derived from the override's
   * RESOLVED path, on every platform — the directory that passed the checks
   * is the one realpath names, and that is the one cleanup and the backend's
   * working directory must operate on.
   */
  const resolved = (base: string): string =>
    path.join(fs.realpathSync(base), "hyphos-rewrite");

  it("returns the same path on every call", () => {
    expect(claudeScratchDir()).toBe(claudeScratchDir());
  });

  it("clears stale contents that could carry project instructions", () => {
    const dir = claudeScratchDir();
    fs.writeFileSync(path.join(dir, "CLAUDE.md"), "borrowed instructions");
    expect(claudeScratchDir()).toBe(dir);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("stays out of the system temp directory on Linux", () => {
    const dir = claudeScratchDir();
    const perUserTemp =
      process.platform === "darwin" || process.platform === "win32";
    expect(dir.startsWith(os.tmpdir() + path.sep)).toBe(perUserTemp);
    expect(path.basename(dir)).toBe("hyphos-rewrite");
  });

  it("refuses a scratch path that is not a folder the user owns", () => {
    // Runs against a relocated path (HYPHOS_SCRATCH): planting the symlink at
    // the real scratch path raced every other caller of it in the same run,
    // and on Linux the real path is not under the system temp at all. The
    // override names a parent; the guarded path is its hyphos-rewrite child.
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-scratch-test-"));
    process.env.HYPHOS_SCRATCH = base;
    const dir = resolved(base);
    try {
      claudeScratchDir();
      const decoy = fs.mkdtempSync(path.join(base, "decoy-"));
      fs.rmSync(dir, { recursive: true, force: true });
      fs.symlinkSync(decoy, dir);
      expect(() => claudeScratchDir()).toThrow(/not a folder you own/);
      // Remove the link (not the decoy) and leave a real scratch directory
      // behind, so the final call sees the guarded path resolve clean again.
      fs.rmSync(dir, { force: true });
      fs.rmSync(decoy, { recursive: true, force: true });
      expect(claudeScratchDir()).toBe(dir);
    } finally {
      delete process.env.HYPHOS_SCRATCH;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("works through a symlinked override, pinned to what it points at", () => {
    // Validation follows a symlinked override, so the scratch must live in
    // the target, named by its resolved path — not re-derived from the link
    // on every later use, where replacing the link could redirect cleanup
    // and the backend's working directory after the checks passed.
    const target = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-scratch-t-"));
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-scratch-b-"));
    const link = path.join(base, "override-link");
    fs.symlinkSync(target, link);
    process.env.HYPHOS_SCRATCH = link;
    try {
      const dir = claudeScratchDir();
      expect(dir).toBe(resolved(target));
      expect(fs.existsSync(path.join(target, "hyphos-rewrite"))).toBe(true);
      // Stale contents clear in the validated directory, and nothing lands
      // beside the link itself.
      fs.writeFileSync(path.join(dir, "CLAUDE.md"), "stale");
      claudeScratchDir();
      expect(fs.readdirSync(dir)).toEqual([]);
      expect(fs.readdirSync(base)).toEqual(["override-link"]);
    } finally {
      delete process.env.HYPHOS_SCRATCH;
      fs.rmSync(base, { recursive: true, force: true });
      fs.rmSync(target, { recursive: true, force: true });
    }
  });

  it("validates and uses one resolved directory when the override ends in symlink/..", () => {
    // statSync(override) resolves the symlink before the parent hop, while
    // realpathSync(override) pops the component lexically — so the old
    // validate-then-resolve order checked the target's parent while the
    // scratch child, the directory emptied before every backend run, lived
    // in the link's parent. The override is resolved once, and that one
    // directory is both checked and used.
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-scratch-b-"));
    const badParent = fs.mkdtempSync(
      path.join(os.tmpdir(), "hyphos-scratch-p-"),
    );
    const target = path.join(badParent, "t");
    fs.mkdirSync(target);
    const link = path.join(base, "override-link");
    fs.symlinkSync(target, link);
    try {
      // The target's parent is group- and world-writable: it is the
      // directory statSync(override) would have validated, and the one the
      // checks must refuse.
      if (process.platform !== "win32") fs.chmodSync(badParent, 0o777);
      process.env.HYPHOS_SCRATCH = path.join(link, "..");
      const dir = claudeScratchDir();
      expect(dir).toBe(resolved(base));
      expect(fs.existsSync(path.join(base, "hyphos-rewrite"))).toBe(true);
      expect(fs.existsSync(path.join(badParent, "hyphos-rewrite"))).toBe(false);
    } finally {
      delete process.env.HYPHOS_SCRATCH;
      if (process.platform !== "win32") fs.chmodSync(badParent, 0o700);
      fs.rmSync(base, { recursive: true, force: true });
      fs.rmSync(badParent, { recursive: true, force: true });
    }
  });

  it("never clears anything but its own child under a relocated parent", () => {
    // The override names a parent the operator may keep other things in; an
    // unrelated file beside the scratch child must survive initialization
    // (and re-initialization), while stale contents inside the child do not.
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-scratch-test-"));
    fs.writeFileSync(path.join(base, "operators-notes.txt"), "not hyphos's");
    process.env.HYPHOS_SCRATCH = base;
    try {
      const dir = claudeScratchDir();
      expect(dir).toBe(resolved(base));
      expect(fs.existsSync(path.join(base, "operators-notes.txt"))).toBe(true);
      fs.writeFileSync(path.join(dir, "CLAUDE.md"), "stale");
      claudeScratchDir();
      expect(fs.readdirSync(dir)).toEqual([]);
      expect(fs.existsSync(path.join(base, "operators-notes.txt"))).toBe(true);
    } finally {
      delete process.env.HYPHOS_SCRATCH;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("refuses an override parent that is not the user's alone", () => {
    // Whoever controls the parent can replace or steer the scratch child
    // after every child-side check, so a group- or world-writable parent is
    // refused before anything runs in it. (Ownership by another account
    // cannot be staged from a test; the writable-mode check fires first in
    // that case too, since a foreign owner's folder passes no check here.)
    // The mode assertions are Unix-only: Windows cannot express the
    // difference between 0770 and 0700, so there the parent is accepted as
    // the operator's own responsibility instead of checked.
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-scratch-test-"));
    process.env.HYPHOS_SCRATCH = base;
    try {
      if (process.platform !== "win32") {
        fs.chmodSync(base, 0o770); // group-writable
        expect(() => claudeScratchDir()).toThrow(/not a directory you control/);
        fs.chmodSync(base, 0o777); // world-writable
        expect(() => claudeScratchDir()).toThrow(/not a directory you control/);
        fs.chmodSync(base, 0o700); // the user's alone again
      }
      expect(claudeScratchDir()).toBe(resolved(base));
    } finally {
      delete process.env.HYPHOS_SCRATCH;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("refuses an override parent that is missing or not a directory", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-scratch-test-"));
    process.env.HYPHOS_SCRATCH = base;
    try {
      process.env.HYPHOS_SCRATCH = path.join(base, "no-such-dir");
      expect(() => claudeScratchDir()).toThrow(/not a directory you control/);
      const file = path.join(base, "a-file");
      fs.writeFileSync(file, "not a dir");
      process.env.HYPHOS_SCRATCH = file;
      expect(() => claudeScratchDir()).toThrow(/not a directory you control/);
    } finally {
      delete process.env.HYPHOS_SCRATCH;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("tightens a pre-existing permissive scratch child", () => {
    // Recursive mkdir leaves an existing child's mode untouched; an empty
    // 0777 child planted at the path must not survive as the backend's
    // trusted working directory. (The mode assertion is Unix-only — Windows
    // cannot express it.)
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "hyphos-scratch-test-"));
    process.env.HYPHOS_SCRATCH = base;
    try {
      const dir = path.join(resolved(base));
      fs.mkdirSync(dir, 0o777);
      expect(claudeScratchDir()).toBe(dir);
      if (process.platform !== "win32") {
        expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      }
    } finally {
      delete process.env.HYPHOS_SCRATCH;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
