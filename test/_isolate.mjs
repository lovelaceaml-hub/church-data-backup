// Pin every live path to a temp directory BEFORE scripts/lib.mjs is imported.
//
// This module exists because ESM hoists imports: any `process.env.X = ...` at
// the top of a test file runs AFTER every import in that file has already
// executed, so lib.mjs would have read the real paths first. Importing this
// module before lib.mjs is the only ordering that works.
//
// scripts/lib.mjs resolves BACKUP_DIR, OFFSITE_DIR and the ledger path from
// these variables, defaulting to the LIVE church backup directory, the LIVE
// Google Drive mirror and the LIVE ledger that gates local deletion. The tests
// all pass explicit paths, but that is a convention, not a guarantee. It has
// already slipped once: four synthetic fixture rows (daily-a.json.enc and
// friends, 4 to 16 bytes) were written into the real
// /Users/anthony/Backups/church-data/.offsite-verified.json by an earlier run of
// this suite. Two sibling repositories had the same class of bug in a worse
// form, writing into a production log and into the shared fleet heartbeat file.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "church-backup-test-"));

// Every test file's synthetic data goes when its process ends (on 2026-10-02
// a day of runs had left about 10 GB behind). Folders a test locked with
// chmod 000 are reopened first so they can be removed.
process.on("exit", () => {
  try {
    execFileSync("/bin/chmod", ["-R", "u+rwx", TEST_ROOT], { stdio: "ignore" });
  } catch {
    // best effort
  }
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

process.env.CHURCH_BACKUP_DIR = path.join(TEST_ROOT, "local");
process.env.CHURCH_BACKUP_OFFSITE_ROOT = path.join(TEST_ROOT, "drive");
process.env.CHURCH_BACKUP_OFFSITE = path.join(TEST_ROOT, "drive", "Backups", "church-data");
process.env.CHURCH_BACKUP_VERIFIED_LEDGER = path.join(TEST_ROOT, "local", ".offsite-verified.json");
process.env.CHURCH_BACKUP_HEARTBEAT = path.join(TEST_ROOT, "heartbeats.jsonl");

// The Mac data job (scripts/mac-*.mjs) resolves its own folders, its synthetic
// home, both Drive destinations, its heartbeat and the shared lock from these.
// Its defaults are the LIVE Mac backup folder, the real home folder, the real
// Drive and the live church lock, so every one is pinned here.
process.env.MAC_BACKUP_DIR = path.join(TEST_ROOT, "mac-local");
process.env.MAC_BACKUP_HOME = path.join(TEST_ROOT, "home");
process.env.MAC_BACKUP_OFFSITE_ROOT = path.join(TEST_ROOT, "drive");
process.env.MAC_BACKUP_PERSONAL_OFFSITE = path.join(TEST_ROOT, "drive", "Automation", "Backups", "mac-data");
process.env.MAC_BACKUP_WORK_OFFSITE = path.join(TEST_ROOT, "drive", "Work", "OptimuMedicine", "Backups", "mac-work-data");
process.env.MAC_BACKUP_HEARTBEAT = path.join(TEST_ROOT, "heartbeats.jsonl");
process.env.MAC_BACKUP_LOCK_FILE = path.join(TEST_ROOT, "local", ".backup.lock");
