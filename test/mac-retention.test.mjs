import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

// Must come before the lib.mjs import; see test/_isolate.mjs for why.
import { TEST_ROOT } from "./_isolate.mjs";

import { isoWeek, loadLedger, makeLedgerRow, pruneOffsite, saveLedgerAtomic, selectRetention } from "../scripts/lib.mjs";

const DAY = 24 * 60 * 60 * 1000;
const START = Date.UTC(2026, 0, 1, 11, 30);

function stamp(ms) {
  return new Date(ms).toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "T") + "Z";
}

function nightly(days, { set = "app-state", gaps = [] } = {}) {
  const entries = [];
  for (let day = 0; day < days; day += 1) {
    if (gaps.includes(day)) continue;
    const ms = START + day * DAY;
    entries.push({ name: `daily-${stamp(ms)}-${set}.tar.gz.enc`, date: new Date(ms).toISOString() });
  }
  return entries;
}

test("40 consecutive nights keep 14 days plus one per older ISO week", () => {
  const entries = nightly(40);
  const { keep, drop } = selectRetention(entries, { daily: 14, weekly: 8 });
  const newest14 = entries.slice(-14).map((entry) => entry.name);
  for (const name of newest14) assert.ok(keep.some((entry) => entry.name === name));
  const older = keep.filter((entry) => !newest14.includes(entry.name));
  const weeks = new Set(older.map((entry) => isoWeek(new Date(entry.date))));
  assert.equal(weeks.size, older.length, "one per week");
  assert.ok(older.length >= 3 && older.length <= 5, `26 older days span 4 or 5 ISO weeks, kept ${older.length}`);
  assert.equal(keep.length + drop.length, 40);
});

test("enough history keeps exactly 14 daily plus 8 weekly", () => {
  const { keep } = selectRetention(nightly(120), { daily: 14, weekly: 8 });
  assert.equal(keep.length, 22);
});

test("gaps in the nightly run still keep the newest 14 nights that exist", () => {
  const entries = nightly(30, { gaps: [25, 26, 27] });
  const { keep } = selectRetention(entries, { daily: 14, weekly: 8 });
  const kept = new Set(keep.map((entry) => entry.name));
  const expected = entries.slice(-14);
  for (const entry of expected) assert.ok(kept.has(entry.name), `${entry.name} kept`);
});

test("two runs on the same day count as one day and the newer one is kept", () => {
  const entries = nightly(20);
  const extra = { name: `daily-${stamp(START + 19 * DAY + 3_600_000)}-app-state.tar.gz.enc`, date: new Date(START + 19 * DAY + 3_600_000).toISOString() };
  const { keep, drop } = selectRetention([...entries, extra], { daily: 14, weekly: 8 });
  assert.ok(keep.some((entry) => entry.name === extra.name), "the later same-day run is kept");
  assert.ok(drop.some((entry) => entry.name === entries.at(-1).name), "the earlier same-day run is dropped");
  const days = new Set(keep.slice(0, 14).map((entry) => entry.date.slice(0, 10)));
  assert.equal(days.size, 14, "14 distinct days are still covered");
});

test("latest keeps the newest N and pinned seed snapshots are never dropped", () => {
  const entries = nightly(20, { set: "small-files" });
  const seed = entries[0].name;
  const { keep, drop } = selectRetention(entries, { latest: 8, pinned: [seed] });
  assert.equal(keep.length, 9, "8 newest plus the pinned seed");
  assert.ok(keep.some((entry) => entry.name === seed));
  assert.ok(!drop.some((entry) => entry.name === seed));
  assert.equal(selectRetention(entries.slice(0, 2), { latest: 2 }).drop.length, 0);
});

function pruneFixture() {
  const root = fs.mkdtempSync(path.join(TEST_ROOT, "prune-"));
  const offsiteDir = path.join(root, "drive");
  fs.mkdirSync(offsiteDir);
  const ledgerPath = path.join(root, "ledger.json");
  return { root, offsiteDir, ledgerPath };
}

// Writes each file to the fake Drive and, unless told otherwise, a ledger row
// exactly as a genuine read would: real size, real SHA-256, real mtime.
function put(f, names, { ledger = true } = {}) {
  const rows = {};
  for (const name of names) {
    const target = path.join(f.offsiteDir, name);
    fs.writeFileSync(target, name);
    const stat = fs.statSync(target);
    if (ledger) {
      rows[name] = makeLedgerRow({
        name,
        size: stat.size,
        sha256: crypto.createHash("sha256").update(name).digest("hex"),
        mtime: stat.mtime,
        mtimeMs: stat.mtimeMs,
        verifiedAt: new Date(),
      });
    }
  }
  if (ledger) saveLedgerAtomic(f.ledgerPath, rows);
}

const owns = (name) => /^daily-\d{8}T\d{4}Z-[a-z-]+\.tar\.gz\.enc$/.test(name);
const groupKey = (name) => name.replace(/^daily-\d{8}T\d{4}Z-/, "");

test("pruneOffsite deletes only owned, superseded files whose newer copies are verified and uploaded", () => {
  const f = pruneFixture();
  const entries = nightly(5);
  put(f, entries.map((entry) => entry.name));
  const group = selectRetention(entries, { latest: 2 });
  const result = pruneOffsite({ ...f, ownsName: owns, groupKey, groups: [group], isUploaded: () => true });
  assert.deepEqual(result.deleted.sort(), entries.slice(0, 3).map((entry) => entry.name).sort());
  assert.deepEqual(fs.readdirSync(f.offsiteDir).sort(), entries.slice(3).map((entry) => entry.name).sort());
  const { ledger } = loadLedger(f.ledgerPath);
  assert.deepEqual(Object.keys(ledger).sort(), entries.slice(3).map((entry) => entry.name).sort(), "deleted rows leave the ledger");
});

test("pruneOffsite keeps everything while a newer copy lacks a ledger row", () => {
  const f = pruneFixture();
  const entries = nightly(4);
  put(f, entries.slice(0, 3).map((entry) => entry.name));
  put(f, [entries[3].name], { ledger: false });
  const result = pruneOffsite({ ...f, ownsName: owns, groupKey, groups: [selectRetention(entries, { latest: 1 })], isUploaded: () => true });
  assert.deepEqual(result.deleted, []);
  assert.ok(result.held.every((item) => item.reason === "newer_not_verified"));
  assert.equal(fs.readdirSync(f.offsiteDir).length, 4);
});

test("pruneOffsite keeps everything while a newer copy is not uploaded yet", () => {
  const f = pruneFixture();
  const entries = nightly(4);
  put(f, entries.map((entry) => entry.name));
  const newest = entries[3].name;
  const result = pruneOffsite({
    ...f,
    ownsName: owns,
    groupKey,
    groups: [selectRetention(entries, { latest: 1 })],
    isUploaded: (name) => name !== newest,
  });
  assert.deepEqual(result.deleted, []);
  assert.ok(result.held.every((item) => item.reason === "newer_not_uploaded"));
});

test("pruneOffsite never deletes church files or unknown names, even when told to drop them", () => {
  const f = pruneFixture();
  const church = ["daily-2026-09-01-lv-zion-duties.json.enc", "weekly-2026-W35-personal-plaud.sqlite.enc"];
  const stranger = "Anthony notes.txt";
  const mine = nightly(1);
  put(f, [...church, stranger, ...mine.map((entry) => entry.name)]);
  const group = {
    keep: mine,
    drop: [...church, stranger].map((name) => ({ name, date: "2026-01-01T00:00:00Z" })),
  };
  // groupKey lumps everything together, as a buggy caller might: ownsName must still refuse.
  const result = pruneOffsite({ ...f, ownsName: owns, groupKey: () => "same", groups: [group], isUploaded: () => true });
  assert.deepEqual(result.deleted, []);
  assert.equal(result.held.filter((item) => item.reason === "not_owned").length, 3);
  assert.equal(fs.readdirSync(f.offsiteDir).length, 4);
});

test("pruneOffsite does nothing when the ledger is unreadable", () => {
  const f = pruneFixture();
  const entries = nightly(3);
  put(f, entries.map((entry) => entry.name));
  fs.writeFileSync(f.ledgerPath, "{ not json");
  const result = pruneOffsite({ ...f, ownsName: owns, groupKey, groups: [selectRetention(entries, { latest: 1 })], isUploaded: () => true });
  assert.deepEqual(result.deleted, []);
  assert.equal(fs.readdirSync(f.offsiteDir).length, 3);
});

test("pruneOffsite refuses when a newer copy's ledger row is not a real digest", () => {
  const f = pruneFixture();
  const entries = nightly(3);
  put(f, entries.map((entry) => entry.name));
  const newest = entries[2].name;
  const rows = loadLedger(f.ledgerPath).ledger;
  saveLedgerAtomic(f.ledgerPath, { [newest]: makeLedgerRow({ ...rows[newest], sha256: "x" }) });
  const result = pruneOffsite({ ...f, ownsName: owns, groupKey, groups: [selectRetention(entries, { latest: 1 })], isUploaded: () => true });
  assert.deepEqual(result.deleted, []);
  assert.ok(result.held.every((item) => item.reason === "newer_not_verified"));
});

test("pruneOffsite refuses when the newer Drive copy changed after its genuine read", () => {
  const f = pruneFixture();
  const entries = nightly(3);
  put(f, entries.map((entry) => entry.name));
  const newest = path.join(f.offsiteDir, entries[2].name);
  fs.writeFileSync(newest, "different bytes now");
  const result = pruneOffsite({ ...f, ownsName: owns, groupKey, groups: [selectRetention(entries, { latest: 1 })], isUploaded: () => true });
  assert.deepEqual(result.deleted, []);
  assert.ok(result.held.every((item) => item.reason === "newer_changed_since_read"));
});

test("pruneOffsite refuses a group that mixes two sets, even if every copy is proven", () => {
  const f = pruneFixture();
  const appState = nightly(2, { set: "app-state" });
  const other = nightly(3, { set: "small-files" }).slice(2);
  put(f, [...appState, ...other].map((entry) => entry.name));
  const mixed = { keep: other, drop: appState };
  const result = pruneOffsite({ ...f, ownsName: owns, groupKey, groups: [mixed], isUploaded: () => true });
  assert.deepEqual(result.deleted, []);
  assert.ok(result.held.every((item) => item.reason === "mixed_group"));
  assert.equal(fs.readdirSync(f.offsiteDir).length, 3);
});

test("pruneOffsite re-hashes the newest kept copy: a same-size rewrite with its mtime put back is caught", () => {
  const f = pruneFixture();
  const entries = nightly(3);
  put(f, entries.map((entry) => entry.name));
  const newest = path.join(f.offsiteDir, entries[2].name);
  const before = fs.statSync(newest);
  const original = fs.readFileSync(newest);
  fs.writeFileSync(newest, Buffer.alloc(original.length, 0x7a));
  fs.utimesSync(newest, before.atime, before.mtime);
  const result = pruneOffsite({ ...f, ownsName: owns, groupKey, groups: [selectRetention(entries, { latest: 1 })], isUploaded: () => true });
  assert.deepEqual(result.deleted, []);
  assert.ok(result.held.every((item) => ["newest_digest_mismatch", "newer_changed_since_read"].includes(item.reason)));
});

test("pruneOffsite refuses when the newest copy's well-formed digest is wrong", () => {
  const f = pruneFixture();
  const entries = nightly(3);
  put(f, entries.map((entry) => entry.name));
  const newest = entries[2].name;
  const rows = loadLedger(f.ledgerPath).ledger;
  saveLedgerAtomic(f.ledgerPath, { [newest]: makeLedgerRow({ ...rows[newest], sha256: "0".repeat(64) }) });
  const result = pruneOffsite({ ...f, ownsName: owns, groupKey, groups: [selectRetention(entries, { latest: 1 })], isUploaded: () => true });
  assert.deepEqual(result.deleted, []);
  assert.ok(result.held.every((item) => item.reason === "newest_digest_mismatch"));
});
