import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Must come before any scripts/ import; see test/_isolate.mjs for why.
import { TEST_ROOT } from "./_isolate.mjs";

const SCRIPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts");
const HOME = process.env.MAC_BACKUP_HOME;
const PASS = "test-passphrase-not-a-secret";
const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" };

function write(rel, content, when = new Date(Date.now() - 5 * 86400000)) {
  fs.mkdirSync(path.join(HOME, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(HOME, rel), content);
  fs.utimesSync(path.join(HOME, rel), when, when);
}

// The synthetic home and catalog, built before the scripts are imported.
const catalog = [
  { name: "notes", destination: "personal", kind: "tar", cadence: "nightly", compress: true, sensitivity: "personal", sources: ["notes"] },
  { name: "chats", destination: "work", kind: "tar", cadence: "weekly", compress: true, partitionBy: "mtime-month", sensitivity: "mixed", sources: ["chats"] },
  { name: "work-db", destination: "work", kind: "sqlite", cadence: "nightly", sensitivity: "phi-work", sqlite: { db: "work/app.db" } },
  { name: "code", destination: "personal", kind: "git", cadence: "weekly", sensitivity: "personal", git: { repos: ["Projects/app"] } },
  { name: "media", destination: "personal", kind: "mirror", cadence: "weekly", sensitivity: "personal", sources: ["media"], mirror: { settleHours: 1 } },
  { name: "scans", destination: "work", kind: "mirror", cadence: "weekly", sensitivity: "phi-work", sources: ["scans"], mirror: { settleHours: 1 } },
];
const catalogFile = path.join(TEST_ROOT, "restore-catalog.json");
fs.writeFileSync(catalogFile, JSON.stringify(catalog));
process.env.MAC_BACKUP_TEST_SETS = catalogFile;
const uploads = path.join(TEST_ROOT, "restore-uploads.json");
fs.writeFileSync(uploads, JSON.stringify({ notUploaded: ["*"] }));

write("notes/one.txt", "first note\n");
write("notes/sub dir/two.md", "second note\n");
write("chats/sept.json", "{\"m\":9}", new Date(Date.UTC(2026, 8, 12)));
write("chats/oct.json", "{\"m\":10}", new Date(Date.UTC(2026, 9, 1)));
fs.mkdirSync(path.join(HOME, "work"), { recursive: true });
execFileSync("/usr/bin/sqlite3", [path.join(HOME, "work/app.db"), "CREATE TABLE t(a); INSERT INTO t VALUES (1),(2),(3);"]);
write("media/holiday photo.png", crypto.randomBytes(5000));
write("scans/Patient Example Scan.pdf", crypto.randomBytes(3000));
const repo = path.join(HOME, "Projects/app");
fs.mkdirSync(repo, { recursive: true });
execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"], { env: ENV });
write("Projects/app/README.md", "app\n");
execFileSync("git", ["-C", repo, "add", "."], { env: ENV });
execFileSync("git", ["-C", repo, "commit", "-q", "-m", "first"], { env: ENV });
write("Projects/app/README.md", "app\nchanged\n");
write("Projects/app/idea.txt", "untracked\n");

fs.mkdirSync(process.env.MAC_BACKUP_OFFSITE_ROOT, { recursive: true });
const runner = spawnSync(process.execPath, [path.join(SCRIPTS, "mac-backup.mjs")], {
  env: { ...process.env, BACKUP_PASSPHRASE: PASS, MAC_BACKUP_TEST_UPLOAD_STATE: uploads, MAC_BACKUP_TEST_FREE_GB: "100", MAC_BACKUP_OFFSITE_RETRY_MS: "0", MAC_BACKUP_DEADLINE: "23:59" },
  encoding: "utf8",
});

const { DESTINATIONS } = await import("../scripts/mac-sets.mjs");
const { assertRehearsalTarget, cleanRehearsals, listSnapshot, newRehearsalDir, rehearse, REHEARSAL_MARKER, REHEARSAL_ROOT } = await import("../scripts/mac-restore.mjs");
const { verify } = await import("../scripts/mac-verify.mjs");

function find(dest, pattern) {
  const dir = DESTINATIONS[dest].localDir;
  return fs.readdirSync(dir).filter((name) => pattern.test(name)).map((name) => path.join(dir, name));
}

test("the synthetic night ran clean", () => {
  assert.equal(runner.status, 0, runner.stdout + runner.stderr);
});

test("a tar snapshot rehearses byte for byte", async () => {
  const [file] = find("personal", /-notes\.tar\.gz\.enc$/);
  const result = await rehearse({ file, pass: PASS });
  assert.equal(result.kind, "tar");
  assert.equal(fs.readFileSync(path.join(result.dir, "notes/sub dir/two.md"), "utf8"), "second note\n");
  assert.ok(fs.existsSync(path.join(result.dir, REHEARSAL_MARKER)));
});

test("each month of a partitioned set rehearses on its own", async () => {
  const files = find("work", /-chats\.m\d{4}-\d{2}\.tar\.gz\.enc$/);
  assert.equal(files.length, 2);
  for (const file of files) {
    const result = await rehearse({ file, pass: PASS });
    assert.equal(result.restored, 1);
  }
});

test("a database rehearses with integrity and row counts", async () => {
  const [file] = find("work", /-work-db\.sqlite\.gz\.enc$/);
  const result = await rehearse({ file, pass: PASS });
  assert.equal(result.integrityOk, true);
  assert.equal(result.rows, 3);
});

test("a git snapshot rebuilds the repo from its anchor in an empty repository and checks the patch", async () => {
  const [file] = find("personal", /-code\.git\.json\.gz\.enc$/);
  const result = await rehearse({ file, pass: PASS });
  assert.equal(result.repos, 1);
  assert.ok(result.commits >= 1);
  assert.equal(result.patchesChecked, 1);
  assert.equal(result.patchesFailed, 0);
  assert.equal(result.untracked, 1);
});

test("mirror objects rehearse by name for personal sets and only by number for work sets", async () => {
  const personal = await rehearse({ setName: "media", match: "holiday", pass: PASS });
  assert.equal(personal.restored, 1);
  const work = await rehearse({ setName: "scans", object: 1, pass: PASS });
  assert.equal(work.restored, 1);
  const restoredWork = fs.readdirSync(work.dir, { recursive: true }).map(String);
  assert.ok(!restoredWork.some((name) => name.includes("Patient")), "a work object restores under a neutral name");
  await assert.rejects(rehearse({ setName: "scans", match: "Patient", pass: PASS }), /by --object/);
});

test("a rehearsal target outside the rehearsal folder, or inside a backed-up folder, is refused", () => {
  assert.throws(() => assertRehearsalTarget(path.join(TEST_ROOT, "elsewhere")), /rehearsal folder/);
  assert.throws(() => assertRehearsalTarget(path.join(HOME, "notes", "x")), /rehearsal folder/);
  const inside = newRehearsalDir("probe-target");
  assert.ok(inside.startsWith(REHEARSAL_ROOT));
});

test("a work set listing prints counts, never a path", async () => {
  const [file] = find("work", /-chats\.m2026-09\.tar\.gz\.enc$/);
  const lines = await listSnapshot(file, PASS);
  assert.ok(lines.some((line) => /1 entries/.test(line)));
  assert.ok(!lines.some((line) => line.includes("chats/")), lines.join("\n"));
  const [personal] = find("personal", /-notes\.tar\.gz\.enc$/);
  assert.ok((await listSnapshot(personal, PASS)).some((line) => line.includes("notes/one.txt")), "personal listings show entries");
});

test("verify passes on every set, and cleaning removes only marked rehearsal folders", async () => {
  const lines = [];
  assert.equal(await verify({ pass: PASS, log: (line) => lines.push(line) }), 0, lines.join("\n"));
  const stranger = path.join(REHEARSAL_ROOT, "keep-me");
  fs.mkdirSync(stranger, { recursive: true });
  assert.ok(cleanRehearsals() >= 1);
  assert.ok(fs.existsSync(stranger), "a folder without the marker is never removed");
  assert.deepEqual(fs.readdirSync(REHEARSAL_ROOT), ["keep-me"]);
});
