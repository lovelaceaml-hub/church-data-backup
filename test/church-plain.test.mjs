import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

// Must come before the lib.mjs import; see test/_isolate.mjs for why.
import { TEST_ROOT } from "./_isolate.mjs";

import { encryptTo, isChurchBackupName, loadLedger, readBackupFile, rotate, syncOffsiteOnce, writePlainTo } from "../scripts/lib.mjs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

function scratch(label) {
  return fs.mkdtempSync(path.join(TEST_ROOT, `${label}-`));
}

test("church backup names: plain .json and .sqlite, older .enc, never hidden files", () => {
  for (const name of ["daily-2026-10-03-lv-zion-duties.json", "weekly-2026-W40-personal-plaud.sqlite", "daily-2026-10-01-lvz-rooms.json.enc", "cutover-20260801171018-lvz-rooms.json.enc"]) {
    assert.equal(isChurchBackupName(name), true, name);
  }
  for (const name of [".offsite-verified.json", ".backup.lock", "notes.txt", "daily-x.json.tmp"]) {
    assert.equal(isChurchBackupName(name), false, name);
  }
});

test("a plain backup is written atomically with owner-only permissions and reads back as is", () => {
  const dir = scratch("plain");
  const file = path.join(dir, "daily-2026-10-03-lv-zion-duties.json");
  writePlainTo(file, Buffer.from("{\"ok\":true}"));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), ["daily-2026-10-03-lv-zion-duties.json"]);
  assert.equal(readBackupFile(file).toString(), "{\"ok\":true}");
});

test("rotation keeps 14 across plain and older encrypted copies together, so the old ones age out", () => {
  const dir = scratch("rotate");
  for (let day = 1; day <= 10; day += 1) fs.writeFileSync(path.join(dir, `daily-2026-09-${String(day).padStart(2, "0")}-lvz-rooms.json.enc`), "old");
  for (let day = 11; day <= 20; day += 1) fs.writeFileSync(path.join(dir, `daily-2026-09-${day}-lvz-rooms.json`), "new");
  fs.writeFileSync(path.join(dir, "daily-2026-09-01-lv-zion-duties.json"), "another source");
  const result = rotate(dir, "daily-", "lvz-rooms", 14, [".json", ".json.enc"]);
  assert.equal(result.deleted, 6);
  const left = fs.readdirSync(dir).filter((name) => name.includes("lvz-rooms")).sort();
  assert.equal(left.length, 14);
  assert.equal(left[0], "daily-2026-09-07-lvz-rooms.json.enc", "the oldest six went first, whatever their extension");
  assert.ok(fs.existsSync(path.join(dir, "daily-2026-09-01-lv-zion-duties.json")), "other sources are untouched");
});

test("the church offsite sync copies plain and older encrypted backups, and never the ledger or lock", () => {
  const root = scratch("church-sync");
  const sourceDir = path.join(root, "local");
  const offsiteRoot = path.join(root, "drive");
  const offsiteDir = path.join(offsiteRoot, "church-data");
  fs.mkdirSync(sourceDir);
  fs.mkdirSync(offsiteRoot);
  fs.writeFileSync(path.join(sourceDir, "daily-2026-10-03-lvz-rooms.json"), "plain");
  fs.writeFileSync(path.join(sourceDir, "daily-2026-10-03-personal-plaud.sqlite"), "db");
  fs.writeFileSync(path.join(sourceDir, "daily-2026-10-02-lvz-rooms.json.enc"), "old");
  fs.writeFileSync(path.join(sourceDir, ".backup.lock"), "");
  const ledgerPath = path.join(sourceDir, ".offsite-verified.json");
  const result = syncOffsiteOnce({ sourceDir, offsiteRoot, offsiteDir, ledgerPath });
  assert.equal(result.copied, 3);
  assert.deepEqual(fs.readdirSync(offsiteDir).sort(), [
    "daily-2026-10-02-lvz-rooms.json.enc",
    "daily-2026-10-03-lvz-rooms.json",
    "daily-2026-10-03-personal-plaud.sqlite",
  ]);
  assert.equal(Object.keys(loadLedger(ledgerPath).ledger).length, 3);
});

test("church verify opens both a plain copy and an older encrypted copy", () => {
  const dir = scratch("verify-mixed");
  const pass = "test-passphrase-not-a-secret";
  const snapshot = { kind: "firestore", version: 1, project: "demo", counts: { collections: 1, documents: 1 }, collections: { notes: [{ id: "a" }] } };
  writePlainTo(path.join(dir, "daily-2026-10-03-demo.json"), Buffer.from(JSON.stringify(snapshot)));
  encryptTo(path.join(dir, "daily-2026-10-01-old.json.enc"), Buffer.from(JSON.stringify(snapshot)), pass);
  assert.equal(readBackupFile(path.join(dir, "daily-2026-10-03-demo.json")).length > 0, true);
  const scripts = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts");
  const result = spawnSync(process.execPath, [path.join(scripts, "verify.mjs"), "--all"], {
    env: { ...process.env, CHURCH_BACKUP_DIR: dir, BACKUP_PASSPHRASE: pass },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /All 2 file\(s\) open and contain data/);
});
