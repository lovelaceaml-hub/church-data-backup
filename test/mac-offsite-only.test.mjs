import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

// Must come before the lib.mjs import; see test/_isolate.mjs for why.
import { TEST_ROOT } from "./_isolate.mjs";

import { loadLedger, makeLedgerRow, reverifyOffsiteOnly, saveLedgerAtomic, syncOffsiteOnce } from "../scripts/lib.mjs";
import { driveUploadState, evictFromDrive, importantFreeBytes } from "../scripts/drive-state.mjs";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 9, 2, 12);
const owns = (name) => name.startsWith("mac-");

function fixture() {
  const root = fs.mkdtempSync(path.join(TEST_ROOT, "reverify-"));
  const f = { localDir: path.join(root, "local"), offsiteDir: path.join(root, "drive"), ledgerPath: path.join(root, "ledger.json") };
  fs.mkdirSync(f.localDir);
  fs.mkdirSync(f.offsiteDir);
  return f;
}

function driveFile(f, name, { bytes = 100, verifiedDaysAgo = 40, local = false } = {}) {
  const data = crypto.randomBytes(bytes);
  const target = path.join(f.offsiteDir, name);
  fs.writeFileSync(target, data);
  if (local) fs.writeFileSync(path.join(f.localDir, name), data);
  const stat = fs.statSync(target);
  saveLedgerAtomic(f.ledgerPath, {
    [name]: makeLedgerRow({
      name,
      size: bytes,
      sha256: crypto.createHash("sha256").update(data).digest("hex"),
      mtime: stat.mtime,
      mtimeMs: stat.mtimeMs,
      verifiedAt: new Date(NOW - verifiedDaysAgo * DAY),
    }),
  });
  return target;
}

test("reverifyOffsiteOnly reads Drive-only files oldest first and honors the file cap", () => {
  const f = fixture();
  driveFile(f, "mac-a.enc", { verifiedDaysAgo: 50 });
  driveFile(f, "mac-b.enc", { verifiedDaysAgo: 90 });
  driveFile(f, "mac-c.enc", { verifiedDaysAgo: 70 });
  driveFile(f, "mac-local.enc", { verifiedDaysAgo: 99, local: true });
  driveFile(f, "mac-fresh.enc", { verifiedDaysAgo: 2 });
  driveFile(f, "daily-2026-08-01-lv-zion-duties.json.enc", { verifiedDaysAgo: 200 });

  const order = [];
  const result = reverifyOffsiteOnly({
    ...f,
    ownsName: owns,
    maxFiles: 2,
    now: NOW,
    evict: (target) => order.push(path.basename(target)) > 0,
  });
  assert.deepEqual(order, ["mac-b.enc", "mac-c.enc"], "oldest verification first; local copies, fresh rows and other jobs skipped");
  assert.equal(result.read, 2);
  assert.equal(result.due, 3);
  assert.deepEqual(result.mismatches, []);
  const { ledger } = loadLedger(f.ledgerPath);
  assert.equal(ledger["mac-b.enc"].verifiedAt, new Date(NOW).toISOString(), "a genuine matching read refreshes the row");
  assert.equal(ledger["mac-a.enc"].verifiedAt, new Date(NOW - 50 * DAY).toISOString(), "unread rows are untouched");
  assert.equal(result.oldestDays, 99, "the oldest owned row still counts toward the 120-day alarm");
});

test("reverifyOffsiteOnly honors the byte cap but lets the first file of a night exceed it", () => {
  const f = fixture();
  driveFile(f, "mac-big.enc", { bytes: 5000, verifiedDaysAgo: 90 });
  driveFile(f, "mac-mid.enc", { bytes: 800, verifiedDaysAgo: 80 });
  driveFile(f, "mac-small.enc", { bytes: 100, verifiedDaysAgo: 70 });
  const result = reverifyOffsiteOnly({ ...f, ownsName: owns, maxFiles: 10, maxBytes: 1000, now: NOW, evict: () => true });
  assert.equal(result.read, 1, "the big first file is read alone");
  assert.equal(result.bytes, 5000);

  const g = fixture();
  driveFile(g, "mac-mid.enc", { bytes: 800, verifiedDaysAgo: 90 });
  driveFile(g, "mac-mid2.enc", { bytes: 800, verifiedDaysAgo: 85 });
  driveFile(g, "mac-small.enc", { bytes: 100, verifiedDaysAgo: 80 });
  const second = reverifyOffsiteOnly({ ...g, ownsName: owns, maxFiles: 10, maxBytes: 1000, now: NOW, evict: () => true });
  assert.equal(second.read, 2, "800 + 100 fit; the second 800 does not");
  assert.equal(second.bytes, 900);
});

test("a mismatch is reported and its ledger row is left exactly as it was", () => {
  const f = fixture();
  const target = driveFile(f, "mac-damaged.enc", { verifiedDaysAgo: 60 });
  const before = loadLedger(f.ledgerPath).ledger["mac-damaged.enc"];
  fs.writeFileSync(target, crypto.randomBytes(100));
  const result = reverifyOffsiteOnly({ ...f, ownsName: owns, now: NOW, evict: () => true });
  assert.deepEqual(result.mismatches, ["mac-damaged.enc"]);
  assert.deepEqual(loadLedger(f.ledgerPath).ledger["mac-damaged.enc"], before);
});

test("minAgeMs can differ per name (snapshots 30 days, mirror objects 90)", () => {
  const f = fixture();
  driveFile(f, "mac-snap.enc", { verifiedDaysAgo: 40 });
  driveFile(f, "mac-mirror-obj.enc", { verifiedDaysAgo: 40 });
  const result = reverifyOffsiteOnly({
    ...f,
    ownsName: owns,
    now: NOW,
    minAgeMs: (name) => (name.includes("mirror") ? 90 * DAY : 30 * DAY),
    evict: () => true,
  });
  assert.equal(result.read, 1);
  assert.equal(result.due, 1);
});

test("a file whose eviction is not confirmed is not read, keeps its row, and uses no allowance", () => {
  const f = fixture();
  driveFile(f, "mac-cached.enc", { verifiedDaysAgo: 60 });
  const before = loadLedger(f.ledgerPath).ledger["mac-cached.enc"];
  for (const evict of [undefined, () => false, () => { throw new Error("not uploaded"); }]) {
    const result = reverifyOffsiteOnly({ ...f, ownsName: owns, now: NOW, evict });
    assert.equal(result.read, 0);
    assert.equal(result.notEvicted, 1);
  }
  assert.deepEqual(loadLedger(f.ledgerPath).ledger["mac-cached.enc"], before, "the file stays due");

  // Two stuck files ahead of a good one do not starve it with maxFiles = 1.
  const g = fixture();
  driveFile(g, "mac-stuck-1.enc", { verifiedDaysAgo: 90 });
  driveFile(g, "mac-stuck-2.enc", { verifiedDaysAgo: 80 });
  driveFile(g, "mac-good.enc", { verifiedDaysAgo: 70 });
  const result = reverifyOffsiteOnly({
    ...g,
    ownsName: owns,
    now: NOW,
    maxFiles: 1,
    evict: (target) => path.basename(target) === "mac-good.enc",
  });
  assert.equal(result.read, 1);
  assert.equal(result.notEvicted, 2);
  assert.equal(loadLedger(g.ledgerPath).ledger["mac-good.enc"].verifiedAt, new Date(NOW).toISOString());
});

test("a transient Drive error is retried before a re-read counts as failed", () => {
  const f = fixture();
  driveFile(f, "mac-busy.enc", { verifiedDaysAgo: 60 });
  let calls = 0;
  const readFile = (file) => {
    calls += 1;
    if (calls < 3) throw Object.assign(new Error("busy"), { code: "EDEADLK" });
    return fs.readFileSync(file);
  };
  const waits = [];
  const result = reverifyOffsiteOnly({ ...f, ownsName: owns, now: NOW, readFile, waitSync: (ms) => waits.push(ms), evict: () => true });
  assert.equal(result.read, 1);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(waits, [2000, 4000]);
});

test("sourceCheck re-copies a rewritten local file of the same size that the ledger already calls verified", () => {
  const root = fs.mkdtempSync(path.join(TEST_ROOT, "samename-"));
  const sourceDir = path.join(root, "local");
  const offsiteRoot = path.join(root, "drive");
  const offsiteDir = path.join(offsiteRoot, "mac-data");
  fs.mkdirSync(sourceDir);
  fs.mkdirSync(offsiteRoot);
  const name = "daily-20261002T1130Z-exhibition-panels.tar.enc";
  const ledgerPath = path.join(sourceDir, ".offsite-verified.json");
  const fixedSecond = 1_790_000_000;
  fs.writeFileSync(path.join(sourceDir, name), Buffer.alloc(10240, 1));
  fs.utimesSync(path.join(sourceDir, name), fixedSecond, fixedSecond);
  const isBackupFile = (n) => n.endsWith(".enc");
  syncOffsiteOnce({ sourceDir, offsiteRoot, offsiteDir, ledgerPath, sourceCheck: true, isBackupFile, now: NOW });
  assert.ok(loadLedger(ledgerPath).ledger[name].sourceMtimeMs > 0);

  // Same size, different bytes, and the old mtime put back: only ctime and
  // inode show the change, and the church-style check alone would trust the old row.
  const before = fs.statSync(path.join(sourceDir, name));
  fs.rmSync(path.join(sourceDir, name));
  fs.writeFileSync(path.join(sourceDir, name), Buffer.alloc(10240, 2));
  fs.utimesSync(path.join(sourceDir, name), fixedSecond, fixedSecond);
  assert.equal(fs.statSync(path.join(sourceDir, name)).mtimeMs, before.mtimeMs);
  const second = syncOffsiteOnce({ sourceDir, offsiteRoot, offsiteDir, ledgerPath, sourceCheck: true, isBackupFile, now: NOW });
  assert.equal(second.copied, 1, "the changed local file is copied again");
  assert.ok(fs.readFileSync(path.join(offsiteDir, name)).equals(Buffer.alloc(10240, 2)));

  // Without sourceCheck (the church job's behaviour) rows carry no sourceMtimeMs.
  const churchLedger = path.join(sourceDir, "church.json");
  syncOffsiteOnce({ sourceDir, offsiteRoot, offsiteDir: path.join(offsiteRoot, "church"), ledgerPath: churchLedger, isBackupFile, now: NOW });
  assert.equal(loadLedger(churchLedger).ledger[name].sourceMtimeMs, undefined);
});

test("driveUploadState maps File Provider answers, and anything unknown counts as not uploaded", () => {
  const calls = [];
  const exec = (command, args) => {
    calls.push(args.slice(4));
    return JSON.stringify(args.slice(4).map((file) => (file.endsWith("up")
      ? { NSURLIsUbiquitousItemKey: true, NSURLUbiquitousItemIsUploadedKey: true, NSURLUbiquitousItemIsUploadingKey: false, NSURLUbiquitousItemDownloadingStatusKey: "NSURLUbiquitousItemDownloadingStatusCurrent" }
      : file.endsWith("flight")
        ? { NSURLIsUbiquitousItemKey: true, NSURLUbiquitousItemIsUploadedKey: false, NSURLUbiquitousItemIsUploadingKey: true }
        : {})));
  };
  const states = driveUploadState(["/d/up", "/d/flight", "/elsewhere"], { exec });
  assert.deepEqual(states.get("/d/up"), { ubiquitous: true, uploaded: true, uploading: false, downloaded: true });
  assert.equal(states.get("/d/flight").uploaded, false);
  assert.equal(states.get("/d/flight").uploading, true);
  assert.equal(states.get("/elsewhere").uploaded, false);
  assert.equal(calls.length, 1, "one osascript call per batch");

  const many = Array.from({ length: 450 }, (_, i) => `/d/${i}`);
  calls.length = 0;
  driveUploadState(many, { exec });
  assert.equal(calls.length, 3, "batches of 200");
});

test("driveUploadState retries smaller batches after a provider timeout", () => {
  const calls = [];
  const paths = ["/d/up", "/d/pending", "/d/unknown"];
  const exec = (_file, args) => {
    const batch = args.slice(4);
    calls.push(batch);
    if (batch.length > 1) throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
    return JSON.stringify([{
      NSURLIsUbiquitousItemKey: batch[0] !== "/d/unknown",
      NSURLUbiquitousItemIsUploadedKey: batch[0] === "/d/up",
    }]);
  };
  const states = driveUploadState(paths, { exec });
  assert.deepEqual(calls, [paths, paths.slice(0, 1), paths.slice(1), paths.slice(1, 2), paths.slice(2)]);
  assert.deepEqual([...states.values()].map(state => state.uploaded), [true, false, false]);
  assert.throws(() => driveUploadState(["/d/stuck"], {
    exec: () => { throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }); },
  }), { code: "ETIMEDOUT" });
});

test("evictFromDrive and importantFreeBytes parse osascript output", () => {
  const evicted = evictFromDrive(["/d/a", "/d/b"], { exec: () => "[true,false]" });
  assert.equal(evicted.get("/d/a"), true);
  assert.equal(evicted.get("/d/b"), false);
  assert.equal(importantFreeBytes("/x", { exec: () => "156511726700\n" }), 156511726700);
  assert.equal(importantFreeBytes("/x", { exec: () => "null" }), null);
  assert.equal(importantFreeBytes("/x", { exec: () => { throw new Error("no"); } }), null);
});
