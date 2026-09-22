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
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "church-backup-test-"));

process.env.CHURCH_BACKUP_DIR = path.join(TEST_ROOT, "local");
process.env.CHURCH_BACKUP_OFFSITE_ROOT = path.join(TEST_ROOT, "drive");
process.env.CHURCH_BACKUP_OFFSITE = path.join(TEST_ROOT, "drive", "Backups", "church-data");
process.env.CHURCH_BACKUP_VERIFIED_LEDGER = path.join(TEST_ROOT, "local", ".offsite-verified.json");
process.env.CHURCH_BACKUP_HEARTBEAT = path.join(TEST_ROOT, "heartbeats.jsonl");
