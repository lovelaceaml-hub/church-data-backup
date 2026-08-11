#!/usr/bin/env node
/**
 * Nightly encrypted backup of the church app databases.
 *
 *   node scripts/backup.mjs            # take the backup
 *   node scripts/backup.mjs --dry-run  # connect, count, write nothing
 *
 * Design notes worth keeping:
 *
 *   - One source failing must not lose the others. Each source is attempted
 *     independently and the run reports partial success, so a missing Supabase
 *     credential still leaves you with four backed-up Firestore databases.
 *   - Every run writes a heartbeat, success or failure, so the Watchman
 *     notices a missed night. The Family Budget backup does not do this, and
 *     that is exactly why nobody noticed it skip July 23 2026.
 *   - Nothing unencrypted is ever written to disk.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BACKUP_DIR,
  KEEP_DAILY,
  KEEP_WEEKLY,
  encryptTo,
  ensureBackupDir,
  heartbeat,
  isoWeek,
  keychain,
  passphrase,
  promoteWeeklyCopies,
  rotate,
  syncOffsite,
} from "./lib.mjs";
import { accessToken, dumpFirestore } from "./firestore.mjs";
import { connect, dumpPostgres, hostStyle } from "./supabase.mjs";
import { dumpSqlite } from "./sqlite.mjs";

const DRY_RUN = process.argv.includes("--dry-run");

const FIRESTORE_PROJECTS = [
  { project: "lv-zion-duties", app: "Worship duties + New Song" },
  { project: "lv-wm-prayer", app: "Morning Prayer Gathering" },
  { project: "lvz-rooms", app: "Study Rooms" },
  { project: "lvz-tours-2026", app: "Exhibition Tours" },
];

/**
 * Each Supabase database and where its connection string lives in the Keychain.
 * `shared` holds three apps in separate Postgres schemas: public (Bible Study
 * Tracker), quiz (Academy Quiz) and budget (Family Budget).
 */
const SUPABASE_DBS = [
  {
    name: "supabase-shared",
    ref: "hbhkvdbexlewjepwpzhz",
    app: "Bible Study Tracker + Academy Quiz + Family Budget",
    keychainService: "church-backup-db-url-shared",
  },
  {
    name: "supabase-preaching",
    ref: "cvuwdlmlukepwfffpgdu",
    app: "Preaching Partner",
    keychainService: "church-backup-db-url-preaching",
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

// ------------------------------------------------------------------- Firestore

async function backupFirestore(pass, date) {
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
      const file = path.join(BACKUP_DIR, `daily-${date}-${project}.json.enc`);
      encryptTo(file, payload, pass);
      record(project, "ok", `${summary} → ${path.basename(file)}`);
    } catch (e) {
      record(project, "fail", `${e.code ?? e.name}: ${String(e.message).slice(0, 120)}`);
    }
  }
}

// -------------------------------------------------------------------- Supabase

async function backupSupabase(pass, date) {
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
      const file = path.join(BACKUP_DIR, `daily-${date}-${name}.json.enc`);
      encryptTo(file, payload, pass);
      record(name, unreadable === 0 ? "ok" : "fail", `${summary} → ${path.basename(file)}`);
    } catch (e) {
      record(name, "fail", `${e.code ?? e.name}: ${String(e.message).slice(0, 120)}`);
    } finally {
      await sql.end({ timeout: 5 }).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------------- SQLite

async function backupSqlite(pass, date) {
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
      const file = path.join(BACKUP_DIR, `daily-${date}-${name}.sqlite.enc`);
      encryptTo(file, buffer, pass);
      record(name, integrityOk ? "ok" : "fail", `${summary} → ${path.basename(file)}`);
    } catch (e) {
      record(name, "fail", `${e.code ?? e.name}: ${String(e.message).slice(0, 120)}`);
    }
  }
}

// ------------------------------------------------------------------------ main

const now = new Date();
const date = now.toISOString().slice(0, 10);

console.log(`Church data backup — ${now.toLocaleString()}${DRY_RUN ? "  [DRY RUN]" : ""}`);

const pass = DRY_RUN ? "unused-in-dry-run" : passphrase();
if (!DRY_RUN) ensureBackupDir();

await backupFirestore(pass, date);
await backupSupabase(pass, date);
await backupSqlite(pass, date);

if (!DRY_RUN) {
  // Sunday's set is promoted to the weekly keep-list before rotation runs.
  if (now.getUTCDay() === 0) {
    const weekly = promoteWeeklyCopies(BACKUP_DIR, date, isoWeek(now));
    for (const failure of weekly.failures) {
      failures.push(`weekly promotion ${failure.name}: ${failure.code}`);
      console.log(`\n  !! Weekly promotion failed for ${failure.name} (${failure.code}); daily offsite sync will still run.`);
    }
  }

  const offsite = await syncOffsite();
  if (!offsite.ok) {
    failures.push(`offsite: ${offsite.error}`);
    console.log(`\n  !! Google Drive copy failed after ${offsite.attempts} attempts — ${offsite.error}`);
    console.log("     Local encrypted backups were kept, and local rotation is paused until Drive catches up.");
  } else {
    console.log(`\n  ok  Google Drive verified ${offsite.total} encrypted file(s) (${offsite.copied} copied, ${offsite.verified} already matched)`);

    // Only age out local history after Drive has caught up successfully.
    let deleted = 0;
    for (const source of [...FIRESTORE_PROJECTS.map((f) => f.project), ...SUPABASE_DBS.map((d) => d.name)]) {
      deleted += rotate(BACKUP_DIR, "daily-", source, KEEP_DAILY).deleted;
      deleted += rotate(BACKUP_DIR, "weekly-", source, KEEP_WEEKLY).deleted;
    }
    for (const source of SQLITE_DBS.map((d) => d.name)) {
      deleted += rotate(BACKUP_DIR, "daily-", source, KEEP_DAILY, ".sqlite.enc").deleted;
      deleted += rotate(BACKUP_DIR, "weekly-", source, KEEP_WEEKLY, ".sqlite.enc").deleted;
    }
    if (deleted) console.log(`\nRotated out ${deleted} expired backup file(s).`);
  }
}

const ok = results.filter((r) => r.ok).length;
const total = results.length;

const parts = [`${ok}/${total} sources backed up`];
if (pending.length) parts.push(`${pending.length} awaiting setup (${pending.join(", ")})`);
if (failures.length) parts.push(`FAILED: ${failures.join("; ")}`);
const detail = parts.join(" · ");

console.log(`\n${failures.length ? "FAILED" : pending.length ? "OK (setup incomplete)" : "Complete"} — ${detail}`);
if (pending.length && !failures.length) {
  console.log("Nothing is wrong; two sources have not been connected yet. See docs/SETUP-GUIDE.md.");
}

// ok reflects "is anything broken", not "is setup finished" — see record().
if (!DRY_RUN) heartbeat(failures.length === 0, detail);

process.exit(failures.length ? 1 : 0);
