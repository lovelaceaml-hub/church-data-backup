import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Must come before any scripts/ import; see test/_isolate.mjs for why.
import { TEST_ROOT } from "./_isolate.mjs";

import { makeLedgerRow, pruneOffsite, saveLedgerAtomic } from "../scripts/lib.mjs";
import { snapshotGroupKey, snapshotName, snapshotStamp, manifestNameFor } from "../scripts/mac-snapshot.mjs";
import { buildReceipt, receiptHasNoPaths, writeReceipt } from "../scripts/mac-receipt.mjs";

const SCRIPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts");
const DAY = 24 * 60 * 60 * 1000;
const BASE = Date.UTC(2026, 9, 5, 11, 30);

function scratch(label) {
  return fs.mkdtempSync(path.join(TEST_ROOT, `${label}-`));
}

function putProven(dir, names, rows) {
  for (const name of names) {
    fs.writeFileSync(path.join(dir, name), name);
    const stat = fs.statSync(path.join(dir, name));
    rows[name] = makeLedgerRow({ name, size: stat.size, sha256: crypto.createHash("sha256").update(name).digest("hex"), mtime: stat.mtime, mtimeMs: stat.mtimeMs, verifiedAt: new Date() });
  }
}

test("pruning never deletes an older pair while a newer copy's manifest is unverified or not uploaded", () => {
  const dir = scratch("companions");
  const ledgerPath = path.join(dir, ".ledger.json");
  const data = [0, 1, 2].map((night) => snapshotName({ stamp: snapshotStamp(new Date(BASE + night * DAY)), set: "notes", ext: "tar.gz" }));
  const rows = {};
  putProven(dir, data, rows);
  putProven(dir, data.slice(0, 2).map(manifestNameFor), rows);
  fs.writeFileSync(path.join(dir, manifestNameFor(data[2])), "uploading, no ledger row yet");
  saveLedgerAtomic(ledgerPath, rows);
  const groups = [{ keep: [{ name: data[2], date: new Date(BASE + 2 * DAY).toISOString() }], drop: data.slice(0, 2).map((name, night) => ({ name, date: new Date(BASE + night * DAY).toISOString() })) }];
  const args = { offsiteDir: dir, ledgerPath, ownsName: (name) => Boolean(snapshotGroupKey(name)), groupKey: snapshotGroupKey, groups, isUploaded: () => true };
  const held = pruneOffsite({ ...args, companionsOf: (name) => [manifestNameFor(name)] });
  assert.deepEqual(held.deleted, []);
  assert.ok(held.held.every((item) => item.reason === "newer_not_verified"));

  const uploadedButNot = pruneOffsite({ ...args, isUploaded: (name) => !name.includes("manifest"), companionsOf: (name) => [manifestNameFor(name)] });
  assert.deepEqual(uploadedButNot.deleted, []);
});

test("a receipt can never carry a path or a file name", () => {
  const summary = { sets: [{ name: "app-state", destination: "personal", state: "ok" }], destinations: [{ name: "personal", syncOk: true }], seedingBytes: 0 };
  const receipt = buildReceipt({ runId: "20261005T113000000Z", startedAt: "2026-10-05T11:30:00.000Z", finishedAt: "2026-10-05T11:40:00.000Z", summary, written: [{ name: "mac-x.tar.gz", destination: "personal", kind: "tar", storedBytes: 10, sha256: "a".repeat(64) }], reasons: [] });
  assert.equal(JSON.stringify(receipt).includes("mac-x"), false, "file names are dropped");
  assert.equal(receiptHasNoPaths(receipt), true);
  assert.equal(receiptHasNoPaths({ ...receipt, reasons: ["see Users/anthony/x"] }), false);
  assert.throws(() => writeReceipt(scratch("receipts"), { ...receipt, sets: [{ name: "a/b" }] }), /path/);
});

test("test hooks are switched off whenever the job runs against the real home", () => {
  const probe = `import("${path.join(SCRIPTS, "mac-sets.mjs")}").then((m) => console.log(JSON.stringify({ test: m.TEST_MODE, sets: m.SETS.length })));`;
  const real = JSON.parse(execFileSync(process.execPath, ["-e", probe], {
    env: { ...process.env, MAC_BACKUP_HOME: os.homedir(), MAC_BACKUP_TEST_SETS: path.join(TEST_ROOT, "nope.json") },
    encoding: "utf8",
  }));
  assert.equal(real.test, false);
  assert.ok(real.sets > 10, "the real catalog is used, not a test one");
});

// ---------------------------------------------------------- whole-run checks

function fixture(label) {
  const root = fs.mkdtempSync(path.join(TEST_ROOT, `hard-${label}-`));
  const home = path.join(root, "home");
  fs.mkdirSync(path.join(home, "notes"), { recursive: true });
  for (let i = 0; i < 3; i += 1) fs.writeFileSync(path.join(home, "notes", `n${i}.txt`), `note ${i}\n`);
  const drive = path.join(root, "drive");
  fs.mkdirSync(drive);
  const catalog = path.join(root, "catalog.json");
  fs.writeFileSync(catalog, JSON.stringify([{ name: "notes", destination: "personal", kind: "tar", cadence: "nightly", compress: true, sensitivity: "personal", sources: ["notes"] }]));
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
    MAC_BACKUP_LOCK_FILE: path.join(root, "lock", ".backup.lock"),
    MAC_BACKUP_TEST_SETS: catalog,
    MAC_BACKUP_TEST_UPLOAD_STATE: uploads,
    MAC_BACKUP_TEST_FREE_GB: "100",
    MAC_BACKUP_OFFSITE_RETRY_MS: "0",
    MAC_BACKUP_LOCK_WAIT_SECONDS: "5",
    MAC_BACKUP_DEADLINE: "23:59",
  };
  return { root, home, env };
}

function run(f, nowMs, extra = {}) {
  const result = spawnSync(process.execPath, [path.join(SCRIPTS, "mac-backup.mjs")], { env: { ...f.env, MAC_BACKUP_TEST_NOW: new Date(nowMs).toISOString(), ...extra }, encoding: "utf8" });
  const beats = fs.readFileSync(f.env.MAC_BACKUP_HEARTBEAT, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  return { ...result, beat: beats.at(-1) };
}

test("an unreadable state file stops all pruning and turns the night red", () => {
  const f = fixture("state");
  run(f, BASE);
  // The runner rewrites state each night, so the damaged file is handed
  // straight to the offsite child, as a crash between the phases would leave it.
  const statePath = path.join(f.env.MAC_BACKUP_DIR, "state.json");
  fs.writeFileSync(statePath, "{ damaged");
  const offsite = spawnSync(process.execPath, [path.join(SCRIPTS, "mac-offsite.mjs"), "--dest", "personal"], {
    env: { ...f.env, MAC_BACKUP_TEST_NOW: new Date(BASE + DAY).toISOString() },
    encoding: "utf8",
  });
  const line = offsite.stdout.split("\n").find((item) => item.startsWith("@@CHILD_RESULT "));
  const report = JSON.parse(line.slice("@@CHILD_RESULT ".length));
  assert.equal(report.pruneSkipped, "STATE_UNREADABLE");
  assert.ok(report.errorCodes.includes("prune:STATE_UNREADABLE"));
});

test("a clock that went backwards pauses pruning until it passes the last run again", () => {
  const f = fixture("clock");
  run(f, BASE + 10 * DAY);
  fs.writeFileSync(path.join(f.home, "notes", "n9.txt"), "changed\n");
  const back = run(f, BASE + 2 * DAY);
  assert.equal(back.status === 0 || back.status === 1, true);
  const state = JSON.parse(fs.readFileSync(path.join(f.env.MAC_BACKUP_DIR, "state.json"), "utf8"));
  assert.ok(Math.abs(Date.parse(state.nights.maxRunAt) - (BASE + 10 * DAY)) < 5000, "the later run time is kept");
  const offsite = spawnSync(process.execPath, [path.join(SCRIPTS, "mac-offsite.mjs"), "--dest", "personal"], {
    env: { ...f.env, MAC_BACKUP_TEST_NOW: new Date(BASE + 3 * DAY).toISOString() },
    encoding: "utf8",
  });
  const report = JSON.parse(offsite.stdout.split("\n").find((item) => item.startsWith("@@CHILD_RESULT ")).slice("@@CHILD_RESULT ".length));
  assert.equal(report.pruneSkipped, "CLOCK_BACKWARD");
  assert.equal(report.pruned, 0);
});

test("a snapshot staged in the wrong destination folder stops that destination's Drive work", () => {
  const f = fixture("misrouted");
  run(f, BASE);
  const personal = path.join(f.env.MAC_BACKUP_DIR, "personal");
  const work = path.join(f.env.MAC_BACKUP_DIR, "work");
  fs.mkdirSync(work, { recursive: true });
  const stray = fs.readdirSync(personal).find((name) => name.endsWith(".tar.gz"));
  fs.copyFileSync(path.join(personal, stray), path.join(work, stray));
  const offsite = spawnSync(process.execPath, [path.join(SCRIPTS, "mac-offsite.mjs"), "--dest", "work"], { env: f.env, encoding: "utf8" });
  const report = JSON.parse(offsite.stdout.split("\n").find((item) => item.startsWith("@@CHILD_RESULT ")).slice("@@CHILD_RESULT ".length));
  assert.ok(report.errorCodes.includes("route:MISROUTED"));
  assert.equal(report.syncOk, false);
  assert.equal(fs.existsSync(f.env.MAC_BACKUP_WORK_OFFSITE) && fs.readdirSync(f.env.MAC_BACKUP_WORK_OFFSITE).length > 0, false, "nothing reached the work folder");
});

test("pruning refuses when the newest kept copy's manifest no longer matches its recorded hash", () => {
  const dir = scratch("newest-manifest");
  const ledgerPath = path.join(dir, ".ledger.json");
  const data = [0, 1].map((night) => snapshotName({ stamp: snapshotStamp(new Date(BASE + night * DAY)), set: "notes", ext: "tar.gz" }));
  const rows = {};
  putProven(dir, [...data, ...data.map(manifestNameFor)], rows);
  saveLedgerAtomic(ledgerPath, rows);
  // Same size and mtime, different bytes: only a re-hash can tell.
  const target = path.join(dir, manifestNameFor(data[1]));
  const stat = fs.statSync(target);
  fs.writeFileSync(target, "X".repeat(stat.size));
  fs.utimesSync(target, stat.atime, stat.mtime);
  const groups = [{ keep: [{ name: data[1], date: new Date(BASE + DAY).toISOString() }], drop: [{ name: data[0], date: new Date(BASE).toISOString() }] }];
  const result = pruneOffsite({ offsiteDir: dir, ledgerPath, ownsName: (name) => Boolean(snapshotGroupKey(name)), groupKey: snapshotGroupKey, groups, isUploaded: () => true, companionsOf: (name) => [manifestNameFor(name)] });
  assert.deepEqual(result.deleted, []);
  assert.ok(result.held.some((item) => item.reason === "newest_digest_mismatch"));
});

test("a state file damaged before a run is set aside and pruning stays blocked, red, until it is recovered", () => {
  const f = fixture("damaged-before");
  run(f, BASE);
  fs.writeFileSync(path.join(f.env.MAC_BACKUP_DIR, "state.json"), "{ damaged");
  const next = run(f, BASE + DAY);
  assert.equal(next.beat.ok, false);
  assert.match(next.beat.detail, /offsite step error/);
  const state = JSON.parse(fs.readFileSync(path.join(f.env.MAC_BACKUP_DIR, "state.json"), "utf8"));
  assert.equal(state.pruneBlocked, "STATE_DAMAGED");
  assert.ok(fs.readdirSync(f.env.MAC_BACKUP_DIR).some((name) => name.startsWith("state.json.damaged-")), "the damaged file is kept for recovery");
  const later = run(f, BASE + 2 * DAY);
  assert.equal(later.beat.ok, false, "still blocked the next night");
});
