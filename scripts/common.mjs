/**
 * Small helpers shared by the Mac jobs and the cloud job.
 *
 * This module must stay portable: no HOME paths, no Drive mount, no lockf, no
 * osascript, nothing evaluated at import time. scripts/lib.mjs re-exports these
 * so the Mac code keeps importing them from where it always did, while the
 * cloud job (scripts/cloud-backup.mjs) and receipt.mjs import them from here
 * and never load lib.mjs.
 */
import { execFileSync } from "node:child_process";
import os from "node:os";

/**
 * The church job's backup files: plain `.json` and `.sqlite` since
 * 2026-10-02, and the older encrypted `.json.enc` and `.sqlite.enc`. Hidden
 * files (the ledger, the lock) never count.
 */
export function isChurchBackupName(name) {
  return !name.startsWith(".") && /\.(json|sqlite)(\.enc)?$/.test(name);
}

/** Read one secret from the macOS Keychain. Returns "" when absent (or off a Mac). */
export function keychain(service, exec = execFileSync) {
  const account = process.env.USER || os.userInfo().username;
  try {
    return exec("/usr/bin/security", ["find-generic-password", "-a", account, "-s", service, "-w"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}
