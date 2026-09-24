import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "church-backup-drive-path-test-"));
process.env.CHURCH_BACKUP_DIR = path.join(root, "local");
process.env.CHURCH_BACKUP_OFFSITE_ROOT = path.join(root, "drive");
process.env.CHURCH_BACKUP_VERIFIED_LEDGER = path.join(root, "local", ".offsite-verified.json");
process.env.CHURCH_BACKUP_HEARTBEAT = path.join(root, "heartbeats.jsonl");
delete process.env.CHURCH_BACKUP_OFFSITE;

const { OFFSITE_DIR } = await import("../scripts/lib.mjs");

test("church encrypted backups default beneath Automation/Backups", (t) => {
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(
    OFFSITE_DIR,
    path.join(root, "drive", "Automation", "Backups", "church-data"),
  );
});
