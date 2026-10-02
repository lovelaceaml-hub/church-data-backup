import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";

// Must come before any scripts/ import; see test/_isolate.mjs for why.
import { TEST_ROOT } from "./_isolate.mjs";

import { decryptFrom } from "../scripts/lib.mjs";
import { checkSnapshot, gitFingerprint, inspectGitSet, snapshotStamp, writeGitSnapshot } from "../scripts/mac-snapshot.mjs";

const PASS = "test-passphrase-not-a-secret";
const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { env: ENV, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

function scratch(label) {
  return fs.mkdtempSync(path.join(TEST_ROOT, `${label}-`));
}

function write(root, rel, content) {
  fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
}

/** A bare "GitHub" remote and a clone under a synthetic home, with work not on the remote. */
function fixture() {
  const home = scratch("git-home");
  const remote = path.join(scratch("git-remote"), "app.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote], { env: ENV });
  const repo = path.join(home, "Projects", "app");
  fs.mkdirSync(path.dirname(repo), { recursive: true });
  execFileSync("git", ["clone", "-q", remote, repo], { env: ENV });
  git(repo, "checkout", "-q", "-b", "main");
  write(repo, "README.md", "app\n");
  write(repo, ".gitignore", "build/\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "first, pushed");
  git(repo, "push", "-q", "origin", "main");

  // A commit that lives on the remote only as a tag (the archive/* pattern).
  git(repo, "checkout", "-q", "-b", "stale");
  write(repo, "stale.txt", "old idea\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "stale branch, archived as a tag");
  git(repo, "tag", "archive/stale");
  git(repo, "push", "-q", "origin", "archive/stale");
  git(repo, "checkout", "-q", "main");

  // Two unpushed commits, one of them over 2 MB (Lane 0 finding 17).
  write(repo, "data.bin", crypto.randomBytes(2_500_000));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "unpushed 1 (large)");
  write(repo, "notes.md", "unpushed work\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "unpushed 2");

  // Uncommitted edit, untracked file, ignored build output.
  write(repo, "README.md", "app\nedited, not committed\n");
  write(repo, "scratch/idea.txt", "untracked idea\n");
  write(repo, "build/out.js", "ignored output\n");

  // A detached worktree with its own unpushed commit (Lane 0 finding 16).
  const detached = path.join(home, ".codex", "worktrees", "w1", "app");
  fs.mkdirSync(path.dirname(detached), { recursive: true });
  git(repo, "worktree", "add", "-q", "--detach", detached, "main");
  write(detached, "detached.txt", "detached work\n");
  git(detached, "add", ".");
  git(detached, "commit", "-q", "-m", "detached commit");
  return { home, remote, repo, detached };
}

function gitListing(repo) {
  return execFileSync("/usr/bin/find", [path.join(repo, ".git"), "-exec", "stat", "-f", "%N %z %m", "{}", "+"], { encoding: "utf8" });
}

const setFor = (fields = {}) => ({ name: "code-test", kind: "git", destination: "work", sensitivity: "mixed", git: { repos: ["Projects/app"] }, ...fields });

test("key-shaped text in an untracked file is held back, and in a patch it stops the snapshot", async () => {
  const f = fixture();
  const fakeKey = ["gh", "p_", "x".repeat(36)].join("");
  write(f.repo, "scratch/token-note.txt", `oops ${fakeKey}\n`);
  const outDir = scratch("git-secret-out");
  const held = await writeGitSnapshot(setFor(), { home: f.home, outDir, stamp: snapshotStamp(), pass: PASS });
  const doc = JSON.parse(zlib.gunzipSync(decryptFrom(held.file, PASS)).toString("utf8"));
  const main = doc.repos[0].worktrees.find((wt) => !wt.detached);
  assert.ok(!main.untracked.some((file) => file.rel === "scratch/token-note.txt"));
  assert.equal(main.untrackedHeldBack, 1);

  write(f.repo, "README.md", `app\n${fakeKey}\n`);
  await assert.rejects(
    writeGitSnapshot(setFor(), { home: f.home, outDir, stamp: snapshotStamp(new Date(Date.now() + 2000)), pass: PASS }),
    (error) => error.code === "SECRET_IN_GIT"
  );
  const allowed = setFor({ allowKeyShapesIn: ["Projects/app:README.md:github-token"] });
  const ok = await writeGitSnapshot(allowed, { home: f.home, outDir, stamp: snapshotStamp(new Date(Date.now() + 4000)), pass: PASS });
  assert.equal(ok.ok, true, "a reviewed file-level exception lets that one shape in that one file through");

  // The exception names one shape: any other key shape in the same file still stops the snapshot.
  const otherShape = ["AK", "IA", "ABCDEFGHIJKLMNOP"].join("");
  write(f.repo, "README.md", `app\n${fakeKey}\n${otherShape}\n`);
  await assert.rejects(
    writeGitSnapshot(allowed, { home: f.home, outDir, stamp: snapshotStamp(new Date(Date.now() + 6000)), pass: PASS }),
    (error) => error.code === "SECRET_IN_GIT"
  );
});

test("a key inside a binary file of an unpushed commit stops the snapshot", async () => {
  const f = fixture();
  const header = ["-----BEGIN", "RSA", "PRIVATE", "KEY-----"].join(" ");
  write(f.repo, "assets/blob.bin", Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from(header), Buffer.alloc(64)]));
  git(f.repo, "add", ".");
  git(f.repo, "commit", "-q", "-m", "binary with a key inside");
  await assert.rejects(
    writeGitSnapshot(setFor(), { home: f.home, outDir: scratch("git-binary-out"), stamp: snapshotStamp(), pass: PASS }),
    (error) => error.code === "SECRET_IN_GIT"
  );
});

test("a personal git set refuses work material in its unpushed commits", async () => {
  const f = fixture();
  write(f.repo, "billing.md", "Notes for OptimuMedicine\n");
  git(f.repo, "add", ".");
  git(f.repo, "commit", "-q", "-m", "work note");
  const personal = setFor({ destination: "personal", sensitivity: "personal" });
  const info = await inspectGitSet(personal, { home: f.home });
  assert.ok(info.markers > 0);
  await assert.rejects(
    writeGitSnapshot(personal, { home: f.home, outDir: scratch("git-work-out"), stamp: snapshotStamp(), pass: PASS }),
    (error) => error.code === "WORK_MARKER"
  );
});

test("the git fingerprint changes with a new edit to an already modified file, and a missing repo fails the set", async () => {
  const f = fixture();
  const set = setFor();
  const first = await gitFingerprint(set, { home: f.home });
  assert.equal(await gitFingerprint(set, { home: f.home }), first);
  write(f.repo, "README.md", "app\nedited again, same status letter\n");
  assert.notEqual(await gitFingerprint(set, { home: f.home }), first);

  const missing = setFor({ git: { repos: ["Projects/app", "Projects/gone"] } });
  const result = await writeGitSnapshot(missing, { home: f.home, outDir: scratch("git-missing-out"), stamp: snapshotStamp(), pass: PASS });
  assert.equal(result.ok, false);
  assert.equal((await inspectGitSet(missing, { home: f.home })).missing, 1);
});

test("local tags and the stash are captured, and a secret file name in an unpushed commit stops the snapshot", async () => {
  const f = fixture();
  git(f.repo, "tag", "local-only-tag");
  write(f.repo, "README.md", "app\nstashed edit\n");
  git(f.repo, "stash", "push", "-q", "-m", "wip");
  const result = await writeGitSnapshot(setFor(), { home: f.home, outDir: scratch("git-refs-out"), stamp: snapshotStamp(), pass: PASS });
  const doc = JSON.parse(zlib.gunzipSync(decryptFrom(result.file, PASS)).toString("utf8"));
  const bundleFile = path.join(scratch("git-refs-bundle"), "refs.bundle");
  fs.writeFileSync(bundleFile, Buffer.from(doc.repos[0].bundleBase64, "base64"));
  const heads = execFileSync("git", ["bundle", "list-heads", bundleFile], { encoding: "utf8" });
  assert.match(heads, /refs\/tags\/local-only-tag/);
  assert.match(heads, /refs\/stash/);

  write(f.repo, "config/credentials.txt", "nothing key-shaped here\n");
  git(f.repo, "add", ".");
  git(f.repo, "commit", "-q", "-m", "oops");
  await assert.rejects(
    writeGitSnapshot(setFor(), { home: f.home, outDir: scratch("git-name-out"), stamp: snapshotStamp(), pass: PASS }),
    (error) => error.code === "SECRET_IN_GIT"
  );
});

/** Fetch bundles into a fresh, empty repository: no remote, no live repo. */
function restoreFromBundles(label, bundles) {
  const restore = path.join(scratch(label), "app");
  fs.mkdirSync(restore, { recursive: true });
  execFileSync("git", ["init", "-q", restore], { env: ENV });
  bundles.forEach((b64, index) => {
    const file = path.join(path.dirname(restore), `part-${index}.bundle`);
    fs.writeFileSync(file, Buffer.from(b64, "base64"));
    git(restore, "fetch", "-q", file, "refs/heads/*:refs/remotes/backup/*", "refs/tags/*:refs/tags/*");
  });
  return restore;
}

test("an anchor plus a later incremental restore everything from the backup alone, with no GitHub and no live repo", async () => {
  const f = fixture();
  const before = gitListing(f.repo);
  const anchorResult = await writeGitSnapshot(setFor(), { home: f.home, outDir: scratch("git-anchor-out"), stamp: snapshotStamp(), pass: PASS });
  assert.equal(gitListing(f.repo), before, ".git is untouched by the capture");
  assert.equal(anchorResult.ok, true, anchorResult.problems.join(", "));
  assert.equal(anchorResult.manifest.anchor, true);
  assert.equal((await checkSnapshot(anchorResult.file, anchorResult.manifestFile, PASS)).ok, true);
  const anchorDoc = JSON.parse(zlib.gunzipSync(decryptFrom(anchorResult.file, PASS)).toString("utf8"));
  assert.equal(anchorDoc.repos[0].remotes.origin, f.remote, "the remote URL is recorded too");

  // New work after the anchor, then GitHub loses its history (force-push, deleted tag).
  write(f.repo, "after.md", "after the anchor\n");
  git(f.repo, "add", "after.md");
  git(f.repo, "commit", "-q", "-m", "after the anchor");
  const other = path.join(scratch("git-other"), "app");
  execFileSync("git", ["clone", "-q", f.remote, other], { env: ENV });
  git(other, "checkout", "-q", "--orphan", "rewritten");
  write(other, "new.txt", "history rewritten\n");
  git(other, "add", "new.txt");
  git(other, "commit", "-q", "-m", "force-pushed history");
  git(other, "push", "-q", "--force", "origin", "rewritten:main");
  git(other, "push", "-q", "origin", "--delete", "archive/stale");

  const anchor = { name: path.basename(anchorResult.file), tips: anchorResult.manifest.tips };
  const incResult = await writeGitSnapshot(setFor(), { home: f.home, outDir: scratch("git-inc-out"), stamp: snapshotStamp(new Date(Date.now() + 2000)), pass: PASS, anchor });
  assert.equal(incResult.manifest.anchor, false);
  assert.equal((await checkSnapshot(incResult.file, incResult.manifestFile, PASS)).ok, true);
  const incDoc = JSON.parse(zlib.gunzipSync(decryptFrom(incResult.file, PASS)).toString("utf8"));
  assert.ok(incDoc.repos[0].bundleBase64.length < anchorDoc.repos[0].bundleBase64.length / 4, "the incremental is small");

  const restore = restoreFromBundles("git-restore", [anchorDoc.repos[0].bundleBase64, incDoc.repos[0].bundleBase64]);
  const log = git(restore, "log", "--format=%s", "backup/main").trim().split("\n");
  assert.deepEqual(log.slice(0, 3), ["after the anchor", "unpushed 2", "unpushed 1 (large)"]);
  assert.equal(log.at(-1), "first, pushed");
  assert.match(git(restore, "tag", "--list"), /archive\/stale/, "the tag GitHub deleted is still in the backup");

  const main = incDoc.repos[0].worktrees.find((wt) => !wt.detached);
  git(restore, "checkout", "-q", "backup/main");
  const patchFile = path.join(path.dirname(restore), "main.patch");
  fs.writeFileSync(patchFile, main.patch);
  assert.equal(spawnSync("git", ["-C", restore, "apply", "--check", patchFile], { env: ENV }).status, 0);
  assert.deepEqual(main.untracked.map((file) => file.rel), ["scratch/idea.txt"], "untracked present, ignored build output absent");

  const detachedAnchor = anchorDoc.repos[0].worktrees.find((wt) => wt.detached);
  assert.ok(detachedAnchor.detachedBundleBase64, "a detached HEAD's commits are bundled");
  const detachedFile = path.join(path.dirname(restore), "detached.bundle");
  fs.writeFileSync(detachedFile, Buffer.from(detachedAnchor.detachedBundleBase64, "base64"));
  git(restore, "fetch", "-q", detachedFile, "HEAD:refs/remotes/backup/detached");
  assert.equal(git(restore, "log", "--format=%s", "-1", "backup/detached").trim(), "detached commit");
});
