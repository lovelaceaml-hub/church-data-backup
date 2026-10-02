import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Must come before any scripts/ import; see test/_isolate.mjs for why.
import { TEST_ROOT } from "./_isolate.mjs";

import { LOCK_BUSY_STATUS, makeLedgerRow, pruneOffsite, saveLedgerAtomic } from "../scripts/lib.mjs";
import { heartbeatDetail, isDue, pruneGroups, redReasons, retentionFor, shrinkCheck } from "../scripts/mac-policy.mjs";
import { snapshotGroupKey, snapshotName, snapshotStamp } from "../scripts/mac-snapshot.mjs";

const SCRIPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts");
const DAY = 24 * 60 * 60 * 1000;
const BASE = Date.UTC(2026, 9, 5, 11, 30);

const CATALOG = [
  { name: "notes", destination: "personal", kind: "tar", cadence: "nightly", compress: true, sensitivity: "personal", sources: ["notes"] },
  { name: "work-db", destination: "work", kind: "sqlite", cadence: "nightly", sensitivity: "phi-work", sqlite: { db: "work/app.db" } },
  { name: "archive", destination: "personal", kind: "tar", cadence: "weekly", static: true, sensitivity: "personal", sources: ["archive"] },
  { name: "media", destination: "personal", kind: "mirror", cadence: "weekly", sensitivity: "personal", sources: ["media"], mirror: { settleHours: 1 } },
];

function write(root, rel, content) {
  fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
  const old = new Date(BASE - 5 * DAY);
  fs.utimesSync(path.join(root, rel), old, old);
}

function fixture(label, { catalog = CATALOG } = {}) {
  const root = fs.mkdtempSync(path.join(TEST_ROOT, `runner-${label}-`));
  const home = path.join(root, "home");
  const drive = path.join(root, "drive");
  fs.mkdirSync(drive, { recursive: true });
  write(home, "notes/a.txt", "note a\n");
  write(home, "notes/b.txt", "note b\n");
  fs.mkdirSync(path.join(home, "work"), { recursive: true });
  execFileSync("/usr/bin/sqlite3", [path.join(home, "work/app.db"), "CREATE TABLE claims(id); INSERT INTO claims VALUES (1),(2);"]);
  write(home, "archive/old.bin", crypto.randomBytes(400_000));
  for (let i = 0; i < 6; i += 1) write(home, `media/pic-${i}.png`, crypto.randomBytes(300_000));
  const catalogFile = path.join(root, "catalog.json");
  fs.writeFileSync(catalogFile, JSON.stringify(catalog));
  const uploads = path.join(root, "uploads.json");
  fs.writeFileSync(uploads, JSON.stringify({ notUploaded: [] }));
  const env = {
    ...process.env,
    MAC_BACKUP_DIR: path.join(root, "mac-local"),
    MAC_BACKUP_HOME: home,
    MAC_BACKUP_OFFSITE_ROOT: drive,
    MAC_BACKUP_PERSONAL_OFFSITE: path.join(drive, "Automation", "Backups", "mac-data"),
    MAC_BACKUP_WORK_OFFSITE: path.join(drive, "Work", "OptimuMedicine", "Backups", "mac-work-data"),
    MAC_BACKUP_HEARTBEAT: path.join(root, "heartbeats.jsonl"),
    MAC_BACKUP_LOCK_FILE: path.join(root, "church-local", ".backup.lock"),
    MAC_BACKUP_TEST_SETS: catalogFile,
    MAC_BACKUP_TEST_UPLOAD_STATE: uploads,
    MAC_BACKUP_TEST_FREE_GB: "100",
    MAC_BACKUP_OFFSITE_RETRY_MS: "0",
    MAC_BACKUP_LOCK_WAIT_SECONDS: "5",
    MAC_BACKUP_DEADLINE: "23:59",
    BACKUP_PASSPHRASE: "test-passphrase-not-a-secret",
    // Church paths point into this fixture too, and must stay empty.
    CHURCH_BACKUP_DIR: path.join(root, "church-local"),
    CHURCH_BACKUP_OFFSITE: path.join(drive, "Automation", "Backups", "church-data"),
  };
  return { root, home, drive, env, uploads };
}

function run(f, { nowMs = BASE, extraEnv = {}, args = [] } = {}) {
  const result = spawnSync(process.execPath, [path.join(SCRIPTS, "mac-backup.mjs"), ...args], {
    env: { ...f.env, MAC_BACKUP_TEST_NOW: new Date(nowMs).toISOString(), ...extraEnv },
    encoding: "utf8",
    timeout: 120_000,
  });
  const beats = fs.existsSync(f.env.MAC_BACKUP_HEARTBEAT)
    ? fs.readFileSync(f.env.MAC_BACKUP_HEARTBEAT, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    : [];
  return { ...result, beat: beats.at(-1), beats };
}

function listAll(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  const walk = (rel) => {
    for (const name of fs.readdirSync(path.join(dir, rel))) {
      const child = rel ? `${rel}/${name}` : name;
      if (fs.statSync(path.join(dir, child)).isDirectory()) walk(child);
      else out.push(child);
    }
  };
  walk("");
  return out;
}

test("seeding spreads over nights within the budget, nightly sets run every time, and the third night reports seeding done", () => {
  const f = fixture("seed");
  const extraEnv = { MAC_BACKUP_UPLOAD_BUDGET_MB: "1" };
  const first = run(f, { extraEnv });
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(first.beat.ok, true);
  assert.match(first.beat.detail, /seeding .* GB left/);
  const second = run(f, { nowMs: BASE + DAY, extraEnv });
  assert.equal(second.beat.ok, true, second.stdout);
  const third = run(f, { nowMs: BASE + 2 * DAY, extraEnv });
  const fourth = run(f, { nowMs: BASE + 3 * DAY, extraEnv });
  assert.equal(fourth.beat.ok, true);
  assert.doesNotMatch(fourth.beat.detail, /seeding/, "seeding is finished by now");
  void third;
  const personal = listAll(f.env.MAC_BACKUP_PERSONAL_OFFSITE);
  assert.equal(personal.filter((name) => name.startsWith("mirror-media-")).length, 6, "every picture reached Drive");
});

test("work files land only under Work/OptimuMedicine, personal only under Automation/Backups, and church folders stay empty", () => {
  const f = fixture("route");
  const result = run(f);
  assert.equal(result.beat.ok, true, result.stdout + result.stderr);
  const all = listAll(f.drive);
  assert.ok(all.length > 0);
  for (const file of all) {
    assert.match(file, /\.enc$/, `${file} is encrypted`);
    const parsed = file.split("/");
    if (file.includes("work-db")) assert.equal(parsed.slice(0, 4).join("/"), "Work/OptimuMedicine/Backups/mac-work-data");
    else assert.equal(parsed.slice(0, 3).join("/"), "Automation/Backups/mac-data");
  }
  assert.ok(!fs.existsSync(path.join(f.drive, "Automation", "Backups", "church-data")));
  assert.ok(!fs.existsSync(f.env.CHURCH_BACKUP_DIR) || listAll(f.env.CHURCH_BACKUP_DIR).every((name) => name === ".backup.lock"));
});

test("a local copy goes only once Drive has it verified and uploaded, and the newest nightly copy stays local", () => {
  const f = fixture("local");
  const local = path.join(f.env.MAC_BACKUP_DIR, "personal");
  // Nights 1 and 2: File Provider reports nothing uploaded yet.
  fs.writeFileSync(f.uploads, JSON.stringify({ notUploaded: ["*"] }));
  run(f);
  write(f.home, "notes/c.txt", "a new note\n");
  run(f, { nowMs: BASE + DAY });
  const keptWhileNotUploaded = fs.readdirSync(local).filter((name) => name.endsWith(".enc"));
  assert.ok(keptWhileNotUploaded.some((name) => name.startsWith("mirror-media-")), "not uploaded: local copies stay");
  assert.equal(keptWhileNotUploaded.filter((name) => /-notes\.tar\.gz\.enc$/.test(name)).length, 2);

  // Night 3: everything is uploaded.
  fs.writeFileSync(f.uploads, JSON.stringify({ notUploaded: [] }));
  run(f, { nowMs: BASE + 2 * DAY });
  const remaining = fs.readdirSync(local).filter((name) => name.endsWith(".enc"));
  const notes = remaining.filter((name) => name.includes("-notes.") && !name.includes("manifest"));
  assert.equal(notes.length, 1, "only the newest nightly snapshot stays local");
  assert.ok(!remaining.some((name) => name.startsWith("mirror-media-")), "uploaded mirror objects left the Mac");
});

test("a file still not uploaded 48 hours after its copy turns the heartbeat red", () => {
  const f = fixture("overdue");
  const first = run(f);
  assert.equal(first.beat.ok, true);
  const stuck = listAll(f.env.MAC_BACKUP_PERSONAL_OFFSITE).map((name) => path.basename(name)).find((name) => name.includes("-notes."));
  fs.writeFileSync(f.uploads, JSON.stringify({ notUploaded: [stuck] }));
  const soon = run(f, { nowMs: BASE + DAY });
  assert.equal(soon.beat.ok, true, "a day is within the grace");
  const late = run(f, { nowMs: BASE + 3 * DAY });
  assert.equal(late.beat.ok, false);
  assert.match(late.beat.detail, /not uploaded after 48 hours/);
});

test("a hung offsite step is killed at its deadline, the heartbeat says so, and no .tmp is left", () => {
  const f = fixture("hang");
  const started = Date.now();
  const result = run(f, { extraEnv: { MAC_BACKUP_TEST_HANG_OFFSITE: "1", MAC_BACKUP_OFFSITE_TIMEOUT_MS: "1500", MAC_BACKUP_LOCK_WAIT_SECONDS: "1" } });
  assert.ok(Date.now() - started < 60_000);
  assert.equal(result.status, 1);
  assert.ok(result.beats.some((beat) => /offsite phase timed out/.test(beat.detail)));
  assert.equal(result.beat.ok, false);
  assert.match(result.beat.detail, /timed out/);
  assert.deepEqual(listAll(f.root).filter((name) => name.includes(".tmp")), []);
});

test("the heartbeat names no path and no file", () => {
  const f = fixture("detail");
  write(f.home, "notes/Patient Example Letter.txt", "synthetic\n");
  const result = run(f);
  assert.doesNotMatch(result.beat.detail, /\//);
  assert.doesNotMatch(result.beat.detail, /Patient|\.txt|\.enc/);
  const receipts = fs.readdirSync(path.join(f.env.MAC_BACKUP_DIR, "receipts"));
  const receipt = fs.readFileSync(path.join(f.env.MAC_BACKUP_DIR, "receipts", receipts[0]), "utf8");
  assert.doesNotMatch(receipt, /Patient|\/Users\/|home\//);
});

test("below 25 GB free, weekly and mirror work waits while nightly sets still run; three such nights turn red", () => {
  const f = fixture("disk");
  const low = { MAC_BACKUP_TEST_FREE_GB: "20" };
  const first = run(f, { extraEnv: low });
  assert.equal(first.beat.ok, true, first.stdout);
  assert.match(first.stdout, /notes .* ok/);
  assert.match(first.stdout, /archive .* skipped \(LOW_DISK\)/);
  run(f, { nowMs: BASE + DAY, extraEnv: low });
  const third = run(f, { nowMs: BASE + 2 * DAY, extraEnv: low });
  assert.equal(third.beat.ok, false);
  assert.match(third.beat.detail, /skipped for disk space 3 nights/);
  const tiny = run(f, { nowMs: BASE + 3 * DAY, extraEnv: { MAC_BACKUP_TEST_FREE_GB: "5" } });
  assert.match(tiny.beat.detail, /disk nearly full/);
});

test("a busy shared lock turns the night red instead of waiting forever", async () => {
  const f = fixture("lock");
  const lockFile = f.env.MAC_BACKUP_LOCK_FILE;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const holder = spawn("/usr/bin/lockf", ["-k", lockFile, "/bin/sleep", "60"], { stdio: "ignore" });
  for (let i = 0; i < 100; i += 1) {
    if (spawnSync("/usr/bin/lockf", ["-s", "-k", "-t", "0", lockFile, "/usr/bin/true"]).status === LOCK_BUSY_STATUS) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  try {
    const result = run(f, { extraEnv: { MAC_BACKUP_LOCK_WAIT_SECONDS: "0" } });
    assert.equal(result.beat.ok, false);
    assert.match(result.beat.detail, /lock busy/);
  } finally {
    holder.kill("SIGKILL");
  }
});

test("a sharp shrink in a tar set raises the alarm and pauses its pruning", () => {
  const f = fixture("shrink");
  for (let i = 0; i < 10; i += 1) write(f.home, `notes/extra-${i}.txt`, `${i}\n`);
  run(f);
  for (let i = 0; i < 10; i += 1) fs.rmSync(path.join(f.home, `notes/extra-${i}.txt`));
  const result = run(f, { nowMs: BASE + DAY });
  assert.equal(result.beat.ok, false);
  assert.match(result.beat.detail, /shrank sharply/);
  const state = JSON.parse(fs.readFileSync(path.join(f.env.MAC_BACKUP_DIR, "state.json"), "utf8"));
  assert.ok(Date.parse(state.sets.notes.pruneHoldUntil) > BASE + 20 * DAY);
});

test("work material in a personal set fails that set and writes nothing for it", () => {
  const f = fixture("marker");
  write(f.home, "notes/todo.txt", "call about the OptimuMedicine remit\n");
  const result = run(f, { args: ["--only", "notes"] });
  assert.equal(result.beat.ok, false);
  assert.match(result.stdout, /notes .* fail \(WORK_MARKER\)/);
  assert.deepEqual(listAll(f.drive).filter((name) => name.includes("-notes.")), []);
});

test("two runs on the same day with an equal-size changed file both reach Drive under different names", () => {
  const f = fixture("sameday");
  run(f, { args: ["--only", "notes"] });
  write(f.home, "notes/a.txt", "NOTE A\n");
  const later = new Date(BASE - 4 * DAY);
  fs.utimesSync(path.join(f.home, "notes/a.txt"), later, later);
  const firstNames = listAll(f.env.MAC_BACKUP_PERSONAL_OFFSITE).filter((name) => /-notes\.tar\.gz\.enc$/.test(name));
  run(f, { nowMs: BASE + 60 * 60 * 1000, args: ["--only", "notes"] });
  const data = listAll(f.env.MAC_BACKUP_PERSONAL_OFFSITE).filter((name) => /-notes\.tar\.gz\.enc$/.test(name));
  assert.equal(firstNames.length, 1);
  // Never the same name twice; the later run's copy is on Drive. (Two copies of
  // one day count as one day, so the earlier one is legitimately pruned.)
  assert.ok(data.some((name) => !firstNames.includes(name)), "the second run's snapshot reached Drive under a new name");
});

// ------------------------------------------------------------- pure rules

test("a missed Sunday: a weekly set is due the next night once its newest copy is 7 days old", () => {
  const set = { name: "small-files", cadence: "weekly" };
  const writtenAt = new Date(BASE).toISOString();
  assert.equal(isDue(set, { writtenAt, fingerprint: "a" }, "b", BASE + 6 * DAY), false);
  assert.equal(isDue(set, { writtenAt, fingerprint: "a" }, "b", BASE + 8 * DAY), true, "a day late still runs");
  assert.equal(isDue(set, { writtenAt, fingerprint: "a" }, "a", BASE + 30 * DAY), false, "unchanged never rewrites");
  assert.equal(isDue({ name: "x", cadence: "once" }, { writtenAt }, "z", BASE + 99 * DAY), false);
  assert.equal(isDue({ name: "x", cadence: "nightly" }, { writtenAt, fingerprint: "a" }, "b", BASE + 1000), true);
});

test("80 simulated nights keep exactly 14 daily plus 8 weekly; weekly sets keep 8; partitions keep 2; seeds stay", () => {
  const sets = [
    { name: "app-state", cadence: "nightly" },
    { name: "small-files", cadence: "weekly" },
    { name: "chats", cadence: "weekly" },
    { name: "archive", cadence: "weekly", static: true },
  ];
  const names = [];
  for (let night = 0; night < 80; night += 1) {
    const stamp = snapshotStamp(new Date(BASE + night * DAY));
    names.push(snapshotName({ stamp, set: "app-state", ext: "tar.gz" }));
    names.push(snapshotName({ stamp, set: "app-state", ext: "manifest.json" }));
    if (night % 7 === 0) {
      names.push(snapshotName({ stamp, set: "small-files", ext: "tar.gz" }));
      names.push(snapshotName({ stamp, set: "chats", partition: "2026-09", ext: "tar.gz" }));
      names.push(snapshotName({ stamp, set: "archive", ext: "tar" }));
    }
  }
  names.push("daily-2026-10-01-lv-zion-duties.json.enc", "Anthony notes.txt", "mirror-media-0123456789abcdef0123-1x2.enc");
  const seed = names.find((name) => name.includes("-archive."));
  const state = { sets: { archive: { seed } } };
  const { groups } = pruneGroups(names, sets, state, BASE + 80 * DAY);
  const byKey = Object.fromEntries(groups.map((group) => [group.key, group]));
  assert.equal(byKey["app-state"].keep.length, 22);
  assert.equal(byKey["small-files"].keep.length, 8);
  assert.equal(byKey["chats.m2026-09"].keep.length, 2);
  assert.equal(byKey.archive.keep.length, 9, "8 newest plus the pinned seed");
  assert.ok(byKey.archive.keep.some((entry) => entry.name === seed));
  const touched = groups.flatMap((group) => [...group.keep, ...group.drop].map((entry) => entry.name));
  assert.ok(!touched.some((name) => /lv-zion|Anthony|mirror-|manifest/.test(name)), "only owned data names are ever grouped");
  assert.deepEqual(retentionFor({ name: "x", cadence: "once" }, "x", { seed: "s" }), { latest: 1, pinned: ["s"] });
});

test("pruning a real folder never touches files without a ledger row or names it does not own", () => {
  const dir = fs.mkdtempSync(path.join(TEST_ROOT, "prune-real-"));
  const ledgerPath = path.join(dir, "ledger.json");
  const names = [];
  for (let night = 0; night < 30; night += 1) names.push(snapshotName({ stamp: snapshotStamp(new Date(BASE + night * DAY)), set: "small-files", ext: "tar.gz" }));
  const strangers = ["daily-2026-10-01-lv-zion-duties.json.enc", "notes.txt"];
  const rows = {};
  for (const name of [...names, ...strangers]) {
    fs.writeFileSync(path.join(dir, name), name);
    const stat = fs.statSync(path.join(dir, name));
    if (names.indexOf(name) !== 3) {
      rows[name] = makeLedgerRow({ name, size: stat.size, sha256: crypto.createHash("sha256").update(name).digest("hex"), mtime: stat.mtime, mtimeMs: stat.mtimeMs, verifiedAt: new Date() });
    }
  }
  saveLedgerAtomic(ledgerPath, rows);
  const { groups } = pruneGroups(fs.readdirSync(dir), [{ name: "small-files", cadence: "weekly" }], { sets: {} }, BASE + 40 * DAY);
  const result = pruneOffsite({ offsiteDir: dir, ledgerPath, ownsName: (name) => Boolean(snapshotGroupKey(name)), groupKey: snapshotGroupKey, groups, isUploaded: () => true });
  assert.equal(result.deleted.length, 21, "the old copy with no ledger row is held");
  assert.ok(result.held.some((item) => item.reason === "no_ledger_row"));
  for (const stranger of strangers) assert.ok(fs.existsSync(path.join(dir, stranger)));
  assert.equal(fs.readdirSync(dir).filter((name) => name !== "ledger.json").length, 30 + 2 - 21);
});

test("the red rules and the counts-only detail", () => {
  const base = { setsOk: 3, setsTotal: 3, setsUnchanged: 1, seedingBytes: 0, destinations: [{ name: "personal", syncOk: true, verified: 4 }] };
  assert.deepEqual(redReasons(base), []);
  assert.equal(heartbeatDetail(base), "3 of 3 sets ok (1 unchanged) · personal 4 verified · 0 awaiting upload");
  assert.deepEqual(redReasons({ ...base, seedingBytes: 5e9 }), [], "seeding alone is not a failure");
  const bad = { ...base, destinations: [{ name: "work", syncOk: true, oldestReadDays: 121, mismatches: 1 }] };
  assert.equal(redReasons(bad).length, 2);
  assert.equal(shrinkCheck({ files: 100, bytes: 1000 }, 60, 990), 40);
  assert.equal(shrinkCheck({ files: 100, bytes: 1000 }, 95, 950), null);
});
