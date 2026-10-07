#!/usr/bin/env node
/**
 * Nightly encrypted backup of the church app databases.
 *
 *   node scripts/backup.mjs            # take the backup
 *   node scripts/backup.mjs --dry-run  # connect, count, write nothing
 *
 * Which sources (CHURCH_BACKUP_SOURCES, or "sources" in config.local.json at
 * the repository root; see scripts/sources.mjs):
 *   all         Firestore + Supabase + Personal Plaud (default)
 *   plaud-only  Personal Plaud only. From cutover day the cloud job
 *               (scripts/cloud-backup.mjs, GitHub Actions) backs up Firestore
 *               and Supabase and sends the LV Zion receipt. Personal Plaud
 *               keeps its exact destination and behavior.
 *
 * Design notes worth keeping:
 *
 *   - One source failing must not lose the others. Each source is attempted
 *     independently and the run reports partial success, so a missing Supabase
 *     credential still leaves you with four backed-up Firestore databases.
 *   - Every run writes a heartbeat, success or failure, so the Watchman
 *     notices a missed night. The old Family Budget backup did not do this,
 *     and that is exactly why nobody noticed it skip July 23 2026.
 *   - Copies are plain files since 2026-10-02 (Anthony's decision); older
 *     .enc copies still open with the Keychain key.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BACKUP_DIR,
  KEEP_DAILY,
  KEEP_WEEKLY,
  canRotateBackups,
  ensureBackupDir,
  errorTypeName,
  heartbeat,
  isoWeek,
  keychain,
  promoteWeeklyCopies,
  rotate,
  runNodeChild,
  runUnderLock,
  writePlainTo,
} from "./lib.mjs";
import { accessToken, dumpFirestore } from "./firestore.mjs";
import { FIRESTORE_PROJECTS, resolveMacSourceMode } from "./sources.mjs";
import { connect, dumpPostgres, hostStyle } from "./supabase.mjs";
import { dumpSqlite } from "./sqlite.mjs";
import {
  allSourcesCompleteForReceipt,
  createReceipt,
  isCompleteVerifiedRun,
  newReceiptRunId,
  publishReceipt,
} from "./receipt.mjs";

const DRY_RUN = process.argv.includes("--dry-run");
const DEEP_VERIFY = process.argv.includes("--deep-verify");

export function handleFatalError(err) {
  heartbeat(false, errorTypeName(err));
  process.exit(1);
}

process.on("uncaughtException", handleFatalError);
process.on("unhandledRejection", handleFatalError);

if (process.env.CHURCH_BACKUP_TEST_CRASH === "uncaught") {
  throw new TypeError("synthetic test crash");
}
if (process.env.CHURCH_BACKUP_TEST_CRASH === "rejection") {
  Promise.reject(new RangeError("synthetic test rejection"));
  await new Promise((resolve) => setTimeout(resolve, 50));
}

// FIRESTORE_PROJECTS lives in scripts/sources.mjs, shared with the cloud job.

const SOURCE_MODE = resolveMacSourceMode({
  configPath: fileURLToPath(new URL("../config.local.json", import.meta.url)),
  readFile: fs.readFileSync,
});
const PLAUD_ONLY = SOURCE_MODE.mode === "plaud-only";

/**
 * Each Supabase database and where its connection string lives in the Keychain.
 * The old shared "Preaching" project (supabase-shared) was deleted on
 * 2026-09-30: Bible Study Tracker and Academy Quiz moved into lv-preaching,
 * and Family Budget was retired.
 */
const SUPABASE_DBS = [
  {
    name: "supabase-preaching",
    ref: "cvuwdlmlukepwfffpgdu",
    app: "LV Zion app + LV Mission + Mother's Love + Bible Study Tracker + Academy Quiz",
    keychainService: "church-backup-db-url-preaching",
  },
  {
    // The new LV Zion App (fresh start, October 2026). Its own Supabase project,
    // separate from lv-preaching. Added by LV Zion App plan Section 1.
    // Listed in RECEIPT_NON_GATING_SOURCES (scripts/receipt.mjs): a pending or
    // failing night here never withholds the old app's backup receipt.
    name: "supabase-lv-zion-app",
    ref: "xccetvzppouwrlsmiapt",
    app: "LV Zion App (new, lv-zion-app)",
    keychainService: "church-backup-db-url-lv-zion-app",
  },
];

/**
 * SQLite sources back up the FILE, not rows-as-JSON — see scripts/sqlite.mjs.
 * `path` is resolved fresh from HOME every run rather than hardcoded, so this
 * still works if the Mac is ever set up under a different username.
 */
const SQLITE_DBS = [
  {
    name: "personal-plaud",
    app: "Personal Plaud (transcripts, to-dos, memories)",
    path: path.join(os.homedir(), "Projects", "personal-plaud", "data", "personal-plaud.db"),
  },
];

const results = [];
const failures = [];
const pending = [];
let preachingBackup;
let receiptStatus = "not emitted";
let offsite;

/**
 * Three outcomes, not two.
 *
 * A source that has never been configured is *pending setup*, not failing.
 * Reporting it as a failure would make the Watchman raise the same alarm every
 * single morning until Anthony gets round to it — and an alarm you see every
 * day for something you already know about is how a monitor teaches you to
 * ignore it. Outstanding setup belongs on the Finish Line, not in the alarm.
 *
 * A source that *is* configured and then breaks is a real failure and does
 * raise the alarm.
 */
function record(name, state, summary) {
  const ok = state === "ok";
  results.push({ name, ok, state, summary });
  if (state === "fail") failures.push(`${name}: ${summary}`);
  if (state === "pending") pending.push(name);
  console.log(`${{ ok: "  ok ", fail: "  !! ", pending: "  .. " }[state]}${name.padEnd(22)} ${summary}`);
}

const BACKUP_LOCK_FILE = path.join(BACKUP_DIR, ".backup.lock");

/**
 * Re-enter the real backup under macOS's kernel-backed advisory lock.
 * `lockf -k` keeps the coordination file after exit, so a crashed process
 * releases the lock without leaving stale PID-reclamation races behind.
 *
 * The Mac data job (04:30) takes the same lock around its Drive work, so the
 * wait is bounded: after CHURCH_BACKUP_LOCK_WAIT_SECONDS (default two hours)
 * the run stops with a red heartbeat instead of waiting forever unseen.
 */
function runUnderBackupLock() {
  if (DRY_RUN || process.env.CHURCH_BACKUP_LOCK_HELD === "1") return;

  ensureBackupDir();
  const lock = runUnderLock({
    lockFile: BACKUP_LOCK_FILE,
    script: fileURLToPath(import.meta.url),
    argv: process.argv.slice(2),
    envFlag: "CHURCH_BACKUP_LOCK_HELD",
    waitSeconds: Number(process.env.CHURCH_BACKUP_LOCK_WAIT_SECONDS ?? 2 * 60 * 60),
  });
  if (lock.launchError) console.error("\n  !! Backup not started — the backup lock could not be launched.");
  if (lock.busy) {
    heartbeat(false, "backup lock busy");
    console.error("\n  !! Backup not started — another backup held the lock for the whole wait.");
    process.exit(1);
  }
  process.exit(lock.status);
}

runUnderBackupLock();

// ------------------------------------------------------------------- Firestore

async function backupFirestore(date) {
  let token;
  try {
    token = await accessToken();
  } catch {
    for (const { project } of FIRESTORE_PROJECTS) {
      record(project, "fail", "no Firebase CLI credentials — run: firebase login (or firebase login --reauth)");
    }
    return;
  }

  for (const { project, app } of FIRESTORE_PROJECTS) {
    try {
      const snapshot = await dumpFirestore(project, token);
      const { collections, documents, subcollections } = snapshot.counts;
      const summary =
        `${collections} collections, ${documents} documents` +
        (subcollections ? `, ${subcollections} subcollections` : "");

      if (DRY_RUN) {
        record(project, "ok", `${summary} (dry run)`);
        continue;
      }
      const payload = Buffer.from(
        JSON.stringify({ kind: "firestore", version: 1, project, app, takenAt: new Date().toISOString(), ...snapshot }),
        "utf8"
      );
      const file = path.join(BACKUP_DIR, `daily-${date}-${project}.json`);
      writePlainTo(file, payload);
      record(project, "ok", `${summary} → ${path.basename(file)}`);
    } catch (e) {
      record(project, "fail", `${e.code ?? e.name}: ${String(e.message).slice(0, 120)}`);
    }
  }
}

// -------------------------------------------------------------------- Supabase

async function backupSupabase(date) {
  for (const { name, ref, app, keychainService } of SUPABASE_DBS) {
    const url = process.env[`DB_URL_${name.toUpperCase().replace(/-/g, "_")}`] || keychain(keychainService);
    if (!url) {
      record(
        name,
        "pending",
        `not set up yet — see docs/SETUP-GUIDE.md (Keychain: ${keychainService})`
      );
      continue;
    }
    if (hostStyle(url) !== "pooler") {
      record(name, "fail", "connection string is the direct db.* host — use the Session pooler string instead");
      continue;
    }

    const sql = connect(url);
    try {
      const snapshot = await dumpPostgres(sql);
      const { tables, rows, skipped } = snapshot.counts;
      const unreadable = Object.entries(snapshot.tables).filter(([, v]) => v && v.__error).length;
      const summary =
        `${tables} tables, ${rows} rows (read as ${snapshot.readAs}` +
        `${skipped ? `, ${skipped} skipped by policy` : ""}` +
        `${unreadable ? `, ${unreadable} UNREADABLE` : ""})`;

      if (DRY_RUN) {
        record(name, unreadable === 0 ? "ok" : "fail", `${summary} (dry run)`);
        continue;
      }
      const payload = Buffer.from(
        JSON.stringify({ kind: "postgres", version: 1, name, ref, app, takenAt: new Date().toISOString(), ...snapshot }),
        "utf8"
      );
      const file = path.join(BACKUP_DIR, `daily-${date}-${name}.json`);
      writePlainTo(file, payload);
      if (name === "supabase-preaching" && unreadable === 0) {
        preachingBackup = {
          source: name,
          file,
          completedAt: new Date().toISOString(),
          counts: { tables, rows, skipped },
        };
      }
      record(name, unreadable === 0 ? "ok" : "fail", `${summary} → ${path.basename(file)}`);
    } catch (e) {
      record(name, "fail", `${e.code ?? e.name}: ${String(e.message).slice(0, 120)}`);
    } finally {
      await sql.end({ timeout: 5 }).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------------- SQLite

async function backupSqlite(date) {
  for (const { name, app, path: dbPath } of SQLITE_DBS) {
    if (!fs.existsSync(dbPath)) {
      record(name, "fail", `database file not found at ${dbPath}`);
      continue;
    }
    try {
      const { buffer, integrityOk, tables, rows } = dumpSqlite(dbPath);
      const summary = `${Object.keys(tables).length} tables, ${rows} rows` + (integrityOk ? "" : ", INTEGRITY CHECK FAILED");

      if (DRY_RUN) {
        record(name, integrityOk ? "ok" : "fail", `${summary} (dry run)`);
        continue;
      }
      // Saved even when the integrity check fails: a corrupt live database
      // may still be partially recoverable, and this is the only copy. The
      // record below still reports "fail" so the alarm fires either way.
      const file = path.join(BACKUP_DIR, `daily-${date}-${name}.sqlite`);
      writePlainTo(file, buffer);
      record(name, integrityOk ? "ok" : "fail", `${summary} → ${path.basename(file)}`);
    } catch (e) {
      record(name, "fail", `${e.code ?? e.name}: ${String(e.message).slice(0, 120)}`);
    }
  }
}

// ------------------------------------------------------------------------ main

const now = new Date();
const date = now.toISOString().slice(0, 10);
const receiptRunId = newReceiptRunId();

console.log(`Church data backup — ${now.toLocaleString()}${DRY_RUN ? "  [DRY RUN]" : ""}`);

// Plain copies since 2026-10-02, at Anthony's request ("I don't need anything
// to be locked. Not even the church back up"). The older .enc copies stay
// readable with the Keychain key through verify and restore.
if (!DRY_RUN) ensureBackupDir();

if (SOURCE_MODE.error) {
  failures.push(`config: ${SOURCE_MODE.error} (backing up all sources)`);
  console.log(`  !! config: ${SOURCE_MODE.error}; backing up all sources`);
}
if (PLAUD_ONLY) {
  console.log("  -- Firestore and Supabase skipped (plaud-only): the cloud job backs them up");
} else {
  await backupFirestore(date);
  await backupSupabase(date);
}
await backupSqlite(date);

if (!DRY_RUN) {
  // Sunday's set is promoted to the weekly keep-list before rotation runs.
  if (now.getUTCDay() === 0) {
    const weekly = promoteWeeklyCopies(BACKUP_DIR, date, isoWeek(now));
    for (const failure of weekly.failures) {
      failures.push(`weekly promotion ${failure.name}: ${failure.code}`);
      console.log(`\n  !! Weekly promotion failed for ${failure.name} (${failure.code}); daily offsite sync will still run.`);
    }
  }

  if (DEEP_VERIFY) {
    console.log("\n  .. Deep verification enabled: re-reading all offsite copies from Google Drive.");
  }

  heartbeat(false, "offsite phase started");

  const OFFSITE_TIMEOUT_MS = Number(
    process.env.CHURCH_BACKUP_OFFSITE_TIMEOUT_MS ?? 30 * 60 * 1000
  );

  // The sync runs in a child process so the deadline can really stop it, even
  // while a Google Drive read is stuck (see scripts/offsite-child.mjs).
  const child = await runNodeChild({
    script: fileURLToPath(new URL("./offsite-child.mjs", import.meta.url)),
    args: DEEP_VERIFY ? ["--deep-verify"] : [],
    timeoutMs: OFFSITE_TIMEOUT_MS,
  });
  if (child.timedOut) {
    heartbeat(false, "offsite phase timed out");
    console.error("\n  !! Offsite phase timed out; local rotation paused.");
    process.exit(1);
  }
  offsite = child.result ?? {
    ok: false,
    attempts: 0,
    error: `OFFSITE_CHILD_FAILED: offsite sync process ended (${child.signal ?? `exit ${child.code}`}) without a result`,
  };
  if (!offsite.ok) {
    failures.push(`offsite: ${offsite.error}`);
    receiptStatus = "not emitted (offsite sync not verified)";
    console.log(`\n  !! Google Drive copy failed after ${offsite.attempts} attempts: ${offsite.error}`);
    console.log("     Local encrypted backups were kept, and local rotation is paused until Drive catches up.");
    console.log("     Backup receipt not emitted because the complete encrypted offsite sync did not finish.");
  } else {
    console.log(
      `\n  ok  Google Drive verified ${offsite.total} encrypted file(s) (` +
        `${offsite.copied} copied, ` +
        `${offsite.verifiedByRead ?? 0} read this run, ` +
        `${offsite.verifiedByLedger ?? 0} verified by ledger, ` +
        `${offsite.pending ?? 0} pending)`
    );
    if (offsite.ledgerCorrupt) {
      console.log("     Offsite ledger was unparseable: treated as empty and re-verified all files.");
    }

    // Pending or failing non-gating sources (see RECEIPT_NON_GATING_SOURCES)
    // do not block the receipt; they still make the run red below.
    const allSourcesComplete = allSourcesCompleteForReceipt({ results, failures });
    if (PLAUD_ONLY) {
      // The cloud job sends the receipt from cutover day; this job no longer
      // has a Supabase snapshot to vouch for.
      receiptStatus = "not sent (plaud-only: the cloud job sends it)";
    } else if (!isCompleteVerifiedRun({ sourceBackup: preachingBackup, allSourcesComplete, offsite })) {
      receiptStatus =
        offsite?.ok === true && Number.isSafeInteger(offsite.pending) && offsite.pending > 0
          ? `not emitted (offsite verification catching up, ${offsite.pending} file(s) still unread)`
          : "not emitted (backup incomplete)";
      console.log("     Backup receipt not emitted because the complete source set or Preaching snapshot was not verified.");
    } else {
      try {
        const receipt = createReceipt({
          runId: receiptRunId,
          completedAt: preachingBackup.completedAt,
          snapshot: preachingBackup.counts,
          sourceBackup: preachingBackup,
          allSourcesComplete,
          encryptedPath: preachingBackup.file,
          offsite,
        });
        const delivery = await publishReceipt(receipt);
        if (delivery.ok) {
          receiptStatus = `delivered (${delivery.attempts} attempt${delivery.attempts === 1 ? "" : "s"})`;
          console.log(`\n  ok  Backup receipt delivered (${delivery.attempts} attempt${delivery.attempts === 1 ? "" : "s"})`);
        } else {
          receiptStatus = `missing delivery (${delivery.reason})`;
          // A receipt that never reaches the endpoint must make the run red.
          // Without this the heartbeat stays ok:true while the repair gate is
          // blocked, which is the silent-failure shape this whole plan exists to
          // remove. It matters now because RECEIPT_VERSION moved to 2 and the
          // endpoint that accepts it is outside this repository.
          failures.push(`backup receipt: ${delivery.reason}`);
          console.log(`\n  !! Backup receipt missing delivery (${delivery.reason}); the repair gate remains blocked.`);
        }
      } catch (err) {
        receiptStatus = "missing delivery (publisher error)";
        failures.push(`backup receipt: ${errorTypeName(err)}`);
        console.log("\n  !! Backup receipt missing delivery (publisher error); the repair gate remains blocked.");
      }
    }

    // Only age out local history after Drive has caught up successfully.
    // Rotation guard: run only when pending === 0 and all files are within 30 days.
    if (!canRotateBackups(offsite)) {
      const reasons = [];
      if ((offsite.pending ?? 0) > 0) reasons.push(`${offsite.pending} file(s) pending offsite read`);
      if ((offsite.expired ?? 0) > 0) reasons.push(`${offsite.expired} file(s) with verification older than 30 days`);
      console.log(`\n  .. Local rotation paused until offsite verification catches up (${reasons.join(", ")}).`);
    } else {
      let deleted = 0;
      for (const source of [...FIRESTORE_PROJECTS.map((f) => f.project), ...SUPABASE_DBS.map((d) => d.name)]) {
        deleted += rotate(BACKUP_DIR, "daily-", source, KEEP_DAILY, [".json", ".json.enc"]).deleted;
        deleted += rotate(BACKUP_DIR, "weekly-", source, KEEP_WEEKLY, [".json", ".json.enc"]).deleted;
      }
      for (const source of SQLITE_DBS.map((d) => d.name)) {
        deleted += rotate(BACKUP_DIR, "daily-", source, KEEP_DAILY, [".sqlite", ".sqlite.enc"]).deleted;
        deleted += rotate(BACKUP_DIR, "weekly-", source, KEEP_WEEKLY, [".sqlite", ".sqlite.enc"]).deleted;
      }
      if (deleted) console.log(`\nRotated out ${deleted} expired backup file(s).`);
    }
  }
}

const ok = results.filter((r) => r.ok).length;
const total = results.length;

const parts = [`${ok}/${total} sources backed up`];
if (PLAUD_ONLY) parts.push("plaud-only (Firestore and Supabase by the cloud job)");
if (pending.length) parts.push(`${pending.length} awaiting setup (${pending.join(", ")})`);
if (failures.length) parts.push(`FAILED: ${failures.join("; ")}`);
if (offsite?.ledgerCorrupt) parts.push("offsite ledger unparseable (treated as empty)");
if (!DRY_RUN) parts.push(`backup receipt: ${receiptStatus}`);
const detail = parts.join(" · ");

console.log(`\n${failures.length ? "FAILED" : pending.length ? "OK (setup incomplete)" : "Complete"}: ${detail}`);
if (pending.length && !failures.length) {
  console.log("Nothing is wrong; two sources have not been connected yet. See docs/SETUP-GUIDE.md.");
}

// ok reflects "is anything broken", not "is setup finished" — see record().
if (!DRY_RUN) heartbeat(failures.length === 0, detail);

process.exit(failures.length ? 1 : 0);
