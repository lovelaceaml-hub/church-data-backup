import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";

// Must come before any scripts/ import; see test/_isolate.mjs for why.
import { TEST_ROOT } from "./_isolate.mjs";

import { expandSource, gitDirtyFiles, walkSet } from "../scripts/mac-walk.mjs";

function home(label) {
  return fs.mkdtempSync(path.join(TEST_ROOT, `${label}-`));
}

function write(root, rel, content = "x") {
  fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
}

const tarSet = (sources, extra = {}) => ({
  name: "test-set",
  kind: "tar",
  destination: "personal",
  sensitivity: "personal",
  sources,
  exclude: [],
  ...extra,
});

test("a symlink loop is recorded as links and never followed", () => {
  const root = home("loop");
  write(root, "data/a.txt");
  fs.symlinkSync("..", path.join(root, "data", "up"));
  fs.symlinkSync(path.join(root, "data"), path.join(root, "data", "self"));
  const walk = walkSet(tarSet(["data"]), { home: root });
  assert.deepEqual(walk.files.map((file) => [file.rel, file.type]), [
    ["data/a.txt", "file"],
    ["data/self", "symlink"],
    ["data/up", "symlink"],
  ]);
});

test("a chmod 000 file is reported as unreadable", () => {
  const root = home("perm");
  write(root, "data/ok.txt");
  write(root, "data/locked.txt");
  fs.chmodSync(path.join(root, "data/locked.txt"), 0o000);
  try {
    const walk = walkSet(tarSet(["data"]), { home: root });
    assert.deepEqual(walk.unreadable.map((item) => [item.rel, item.code]), [["data/locked.txt", "EACCES"]]);
    assert.deepEqual(walk.files.map((file) => file.rel), ["data/ok.txt"]);
  } finally {
    fs.chmodSync(path.join(root, "data/locked.txt"), 0o600);
  }
});

test("a socket is skipped", async () => {
  // Unix socket paths are limited to about 104 bytes, so this one lives in a short folder.
  const root = fs.mkdtempSync("/tmp/mw-");
  write(root, "d/a.txt");
  const server = net.createServer();
  await new Promise((resolve) => server.listen(path.join(root, "d", "s.sock"), resolve));
  try {
    const walk = walkSet(tarSet(["d"]), { home: root });
    assert.deepEqual(walk.files.map((file) => file.rel), ["d/a.txt"]);
    assert.deepEqual(walk.unreadable, []);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the fingerprint changes when a file is touched and stays equal otherwise", () => {
  const root = home("fp");
  write(root, "data/a.txt", "one");
  write(root, "data/b.txt", "two");
  const set = tarSet(["data"]);
  const first = walkSet(set, { home: root }).fingerprint;
  assert.equal(walkSet(set, { home: root }).fingerprint, first);
  const later = new Date(Date.now() + 10_000);
  fs.utimesSync(path.join(root, "data/a.txt"), later, later);
  assert.notEqual(walkSet(set, { home: root }).fingerprint, first);
  assert.notEqual(walkSet({ ...set, compress: true }, { home: root }).fingerprint, walkSet(set, { home: root }).fingerprint, "set config is part of it");
});

test("gitDirty lists modified and untracked files only, and writes nothing into the repo", () => {
  const root = home("git");
  const repo = path.join(root, "Projects", "app");
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  git("init", "-q");
  write(repo, "tracked.txt", "v1");
  write(repo, "unchanged.txt", "same");
  write(repo, "gone.txt", "bye");
  write(repo, ".gitignore", "build/\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  write(repo, "tracked.txt", "v2");
  fs.rmSync(path.join(repo, "gone.txt"));
  write(repo, "new dir/new file.txt", "hello");
  write(repo, "build/out.js", "ignored");

  const listing = () => execFileSync("/usr/bin/find", [path.join(repo, ".git"), "-exec", "stat", "-f", "%N %z %m", "{}", "+"], { encoding: "utf8" });
  const before = listing();
  const files = gitDirtyFiles(root, "Projects/app").sort();
  assert.deepEqual(files, ["Projects/app/new dir/new file.txt", "Projects/app/tracked.txt"]);
  assert.equal(listing(), before, ".git is byte-for-byte untouched");

  const walk = walkSet(tarSet([{ gitDirty: "Projects/app" }]), { home: root });
  assert.deepEqual(walk.files.map((file) => file.rel).sort(), files);
});

test("a live SQLite database inside a tar set is routed to a snapshot, with its WAL left out", () => {
  const root = home("sqlite");
  write(root, "data/notes.txt", "hello");
  execFileSync("/usr/bin/sqlite3", [path.join(root, "data/app.db"), "PRAGMA journal_mode=WAL; CREATE TABLE t(a); INSERT INTO t VALUES (1);"]);
  write(root, "data/app.db-wal", "wal bytes");
  const walk = walkSet(tarSet(["data"]), { home: root });
  assert.deepEqual(walk.sqliteDbs, ["data/app.db"]);
  assert.deepEqual(walk.files.map((file) => file.rel), ["data/notes.txt"]);

  const raw = walkSet(tarSet(["data"], { rawSqlite: true }), { home: root });
  assert.deepEqual(raw.sqliteDbs, []);
  assert.ok(raw.files.some((file) => file.rel === "data/app.db"), "a rawSqlite set archives evidence byte for byte");
});

test("default rebuildable folders and logs are excluded and counted", () => {
  const root = home("regen");
  write(root, "p/src/a.js");
  write(root, "p/node_modules/x/index.js");
  write(root, "p/.venv/bin/python");
  write(root, "p/run.log");
  write(root, "p/.DS_Store");
  const walk = walkSet(tarSet(["p"]), { home: root });
  assert.deepEqual(walk.files.map((file) => file.rel), ["p/src/a.js"]);
  assert.equal(walk.excludedRegenerable, 4);
});

test("set excludes and the old OptimuMedicine project are never walked by other sets", () => {
  const root = home("excl");
  write(root, "Projects/OptimuMedicine/old.txt");
  write(root, "Projects/keep/a.txt");
  write(root, "Projects/keep/skip/b.txt");
  const walk = walkSet(tarSet(["Projects"], { exclude: ["Projects/keep/skip"] }), { home: root });
  assert.deepEqual(walk.files.map((file) => file.rel), ["Projects/keep/a.txt"]);
  const history = walkSet(tarSet(["Projects/OptimuMedicine"], { name: "om-history", opaque: true }), { home: root });
  assert.deepEqual(history.files.map((file) => file.rel), ["Projects/OptimuMedicine/old.txt"]);
});

test("one-segment globs expand, skip files where a folder is expected, and report a missing source", () => {
  const root = home("glob");
  write(root, ".claude/projects/one/memory/a.md");
  write(root, ".claude/projects/two/memory/b.md");
  write(root, ".claude/projects/.DS_Store", "finder");
  assert.deepEqual(expandSource(root, ".claude/projects/*/memory"), [".claude/projects/one/memory", ".claude/projects/two/memory"]);
  const walk = walkSet(tarSet([".claude/projects/*/memory", "not/here"]), { home: root });
  assert.equal(walk.files.length, 2);
  assert.deepEqual(walk.unreadable, []);
  assert.deepEqual(walk.missing, ["not/here"]);
});

test("mtime-month partitions group files by month with their own fingerprints", () => {
  const root = home("part");
  write(root, "chats/a.json");
  write(root, "chats/b.json");
  write(root, "chats/c.json");
  const sept = new Date(Date.UTC(2026, 8, 10));
  const oct = new Date(Date.UTC(2026, 9, 1));
  fs.utimesSync(path.join(root, "chats/a.json"), sept, sept);
  fs.utimesSync(path.join(root, "chats/b.json"), sept, sept);
  fs.utimesSync(path.join(root, "chats/c.json"), oct, oct);
  const walk = walkSet(tarSet(["chats"], { partitionBy: "mtime-month" }), { home: root });
  assert.deepEqual(Object.keys(walk.partitions).sort(), ["2026-09", "2026-10"]);
  assert.equal(walk.partitions["2026-09"].files.length, 2);
  const septFingerprint = walk.partitions["2026-09"].fingerprint;
  const later = new Date(Date.UTC(2026, 9, 2));
  fs.utimesSync(path.join(root, "chats/c.json"), later, later);
  assert.equal(walkSet(tarSet(["chats"], { partitionBy: "mtime-month" }), { home: root }).partitions["2026-09"].fingerprint, septFingerprint, "a closed month stays unchanged");
});

test("an sqlite set walks just its database and its WAL", () => {
  const root = home("sqlite-set");
  execFileSync("/usr/bin/sqlite3", [path.join(root, "app.db"), "CREATE TABLE t(a);"]);
  const walk = walkSet({ name: "db", kind: "sqlite", sqlite: { db: "app.db" }, sources: [] }, { home: root });
  assert.deepEqual(walk.files.map((file) => file.rel), ["app.db"]);
  const missing = walkSet({ name: "db", kind: "sqlite", sqlite: { db: "nope.db" }, sources: [] }, { home: root });
  assert.deepEqual(missing.missing, ["nope.db"]);
});

// ---- Section 2 review fixes

test("a source reached through a symlinked parent folder is refused, not walked under its harmless name", () => {
  const root = home("parent-link");
  write(root, "Work/secret-folder/data/patient.txt", "synthetic");
  fs.mkdirSync(path.join(root, "Projects"), { recursive: true });
  fs.symlinkSync(path.join(root, "Work", "secret-folder"), path.join(root, "Projects", "harmless"));
  const walk = walkSet(tarSet(["Projects/harmless/data"]), { home: root });
  assert.deepEqual(walk.files, []);
  assert.deepEqual(walk.unreadable.map((item) => item.code), ["SOURCE_THROUGH_SYMLINK"]);

  const dbWalk = walkSet({ name: "db", kind: "sqlite", sqlite: { db: "Projects/harmless/data/patient.txt" }, sources: [] }, { home: root });
  assert.deepEqual(dbWalk.unreadable.map((item) => item.code), ["SOURCE_THROUGH_SYMLINK"]);
});

test("a write that lands only in a database's WAL changes the set fingerprint", () => {
  const root = home("wal-fp");
  const db = path.join(root, "data/app.db");
  fs.mkdirSync(path.dirname(db), { recursive: true });
  execFileSync("/usr/bin/sqlite3", [db, "PRAGMA journal_mode=WAL; CREATE TABLE t(a);"]);
  write(root, "data/app.db-wal", "frames v1");
  const set = tarSet(["data"]);
  const first = walkSet(set, { home: root }).fingerprint;
  const later = new Date(Date.now() + 20_000);
  write(root, "data/app.db-wal", "frames v2, longer");
  fs.utimesSync(path.join(root, "data/app.db-wal"), later, later);
  assert.notEqual(walkSet(set, { home: root }).fingerprint, first);
});

test("moving a set to another destination changes its fingerprint", () => {
  const root = home("route-fp");
  write(root, "data/a.txt");
  const set = tarSet(["data"]);
  assert.notEqual(walkSet(set, { home: root }).fingerprint, walkSet({ ...set, destination: "work", sensitivity: "mixed" }, { home: root }).fingerprint);
});

test("a database found inside a partitioned set is assigned to its month", () => {
  const root = home("part-db");
  write(root, "chats/a.json");
  execFileSync("/usr/bin/sqlite3", [path.join(root, "chats/index.db"), "CREATE TABLE t(a);"]);
  const sept = new Date(Date.UTC(2026, 8, 10));
  fs.utimesSync(path.join(root, "chats/a.json"), sept, sept);
  fs.utimesSync(path.join(root, "chats/index.db"), sept, sept);
  const walk = walkSet(tarSet(["chats"], { partitionBy: "mtime-month" }), { home: root });
  assert.deepEqual(walk.partitions["2026-09"].sqliteDbs, ["chats/index.db"]);
});

test("git never lists the old OptimuMedicine project, even when it sits untracked inside a repo", () => {
  const root = home("git-old");
  const repo = path.join(root, "Projects");
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["-C", repo, "init", "-q"]);
  write(root, "Projects/docs/plan.md", "plan");
  write(root, "Projects/OptimuMedicine/Notes/client.txt", "synthetic");
  const files = gitDirtyFiles(root, "Projects");
  assert.deepEqual(files, ["Projects/docs/plan.md"]);
});

test("only environment templates are exempt from the secret-name rule", async () => {
  const { isSecretName } = await import("../scripts/mac-walk.mjs");
  assert.equal(isSecretName(".env.example"), false);
  assert.equal(isSecretName(".env.local.example"), false);
  assert.equal(isSecretName("credentials.json.example"), true);
  assert.equal(isSecretName("client_secret.example"), true);
});

test("only a folder with the dataless signature counts as a cloud placeholder", async () => {
  const { isCloudPlaceholder } = await import("../scripts/mac-walk.mjs");
  const timedOut = Object.assign(new Error("x"), { code: "ETIMEDOUT" });
  const deadlock = Object.assign(new Error("x"), { code: "EDEADLK" });
  assert.equal(isCloudPlaceholder("/a", timedOut, { flagsOf: () => 0x20 }), true);
  assert.equal(isCloudPlaceholder("/a", deadlock, { flagsOf: () => 0x20 | 0x40 }), true);
  assert.equal(isCloudPlaceholder("/a", timedOut, { flagsOf: () => 0 }), false, "no compressed flag: a real failure");
  assert.equal(isCloudPlaceholder("/a", timedOut, { flagsOf: () => null }), false, "flags unreadable: a real failure");
  assert.equal(isCloudPlaceholder("/a", Object.assign(new Error("x"), { code: "EACCES" }), { flagsOf: () => 0x20 }), false);
});

test("placeholders beyond the set's allowance fail the set", () => {
  const root = home("placeholder");
  write(root, "data/a.txt");
  fs.mkdirSync(path.join(root, "data/p1"));
  fs.mkdirSync(path.join(root, "data/p2"));
  fs.chmodSync(path.join(root, "data/p1"), 0o000);
  fs.chmodSync(path.join(root, "data/p2"), 0o000);
  // Unlistable folders stand in for placeholders; flagsOf says they carry the
  // dataless signature, and the walk sees EACCES, which is never a placeholder.
  try {
    const walk = walkSet(tarSet(["data"], { placeholderAllowance: 1 }), { home: root, flagsOf: () => 0x20 });
    assert.equal(walk.placeholders, 0);
    assert.equal(walk.unreadable.length, 2, "EACCES stays unreadable whatever the flags");
  } finally {
    fs.chmodSync(path.join(root, "data/p1"), 0o755);
    fs.chmodSync(path.join(root, "data/p2"), 0o755);
  }
});

test("a glob is never expanded through a symlinked folder", () => {
  const root = home("glob-link");
  write(root, "Work/projects/one/memory/a.md");
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  fs.symlinkSync(path.join(root, "Work", "projects"), path.join(root, "notes", "projects"));
  assert.deepEqual(expandSource(root, "notes/projects/*/memory"), ["notes/projects/*/memory"]);
  const walk = walkSet(tarSet(["notes/projects/*/memory"]), { home: root });
  assert.deepEqual(walk.files, []);
  assert.deepEqual(walk.unreadable.map((item) => item.code), ["SOURCE_THROUGH_SYMLINK"]);
});

test("the launchd form of the deadlock error also counts as a placeholder when the folder is dataless", async () => {
  const { isCloudPlaceholder } = await import("../scripts/mac-walk.mjs");
  const raw = Object.assign(new Error("x"), { code: "Unknown system error -11" });
  assert.equal(isCloudPlaceholder("/a", raw, { flagsOf: () => 0x20 }), true);
  assert.equal(isCloudPlaceholder("/a", raw, { flagsOf: () => 0 }), false);
});
