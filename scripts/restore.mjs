#!/usr/bin/env node
/**
 * Put a backup back. Guarded, because a restore is the most dangerous thing in
 * this project — it is the one operation that can destroy live data.
 *
 * REHEARSAL (safe, this is what you want almost always):
 *   node scripts/restore.mjs <file.json> --rehearse   (or an older .json.enc)
 *     Writes every collection back under a "rehearsal_<date>_" prefix in the
 *     same project. Cannot touch live collections. Prints counts to compare.
 *     Clean up afterwards with --clean-rehearsal.
 *
 *   node scripts/restore.mjs <file.sqlite> --rehearse (or an older .sqlite.enc)
 *     Decrypts to a standalone file in the backup directory. Never touches
 *     the live database. Open it yourself with `sqlite3 <path>`.
 *
 * REAL RESTORE (destructive, requires a deliberate incantation):
 *   CONFIRM_RESTORE=OVERWRITE_LIVE_DATA node scripts/restore.mjs <file> --overwrite-live
 *
 * The confirmation variable is not a formality. Without it this script will not
 * write to a live collection, table, or SQLite file under any combination of
 * flags. For a SQLite source it also refuses outright if the live file is
 * currently open by a running process (the app must be stopped first), and it
 * saves the file it is about to replace beside itself before writing.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BACKUP_DIR, readBackupFile, rehearsalColumnNames, rehearsalTableName } from "./lib.mjs";
import { accessToken, documentsRoot, emulatorHost } from "./firestore.mjs";
import { connect, hostStyle } from "./supabase.mjs";
import { inspectSqliteBuffer } from "./sqlite.mjs";

const CONFIRM = "OVERWRITE_LIVE_DATA";
const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const rehearse = args.includes("--rehearse");
const overwrite = args.includes("--overwrite-live");
const clean = args.includes("--clean-rehearsal");
const onlyTables = args.flatMap((arg, index) => arg === "--only-table" ? [args[index + 1]] : [])
  .filter((name) => typeof name === "string" && name.length > 0);

function die(msg) {
  console.error(msg);
  process.exit(2);
}

if (!file) die("Usage: node scripts/restore.mjs <file.json> --rehearse");
if (!fs.existsSync(file)) die(`No such file: ${file}`);
if (!rehearse && !overwrite && !clean) {
  die(
    "Refusing to do anything without an explicit mode.\n" +
      "  --rehearse         safe: restore into prefixed scratch collections\n" +
      "  --overwrite-live   destructive: needs CONFIRM_RESTORE=" +
      CONFIRM
  );
}
if (overwrite && process.env.CONFIRM_RESTORE !== CONFIRM) {
  die(
    `Refusing to overwrite live data.\n` +
      `A real restore replaces what is there now. If that is genuinely what you\n` +
      `want, re-run with:\n\n  CONFIRM_RESTORE=${CONFIRM} node scripts/restore.mjs ${path.basename(file)} --overwrite-live\n`
  );
}
if (overwrite && onlyTables.length) {
  die("--only-table is rehearsal-only. A live restore must use the complete encrypted snapshot.");
}

// A .sqlite (or older .sqlite.enc) file is not JSON — it is the database file itself, read
// and inspected inside restoreSqlite() below instead.
const isSqlite = /\.sqlite(\.enc)?$/.test(file);
const snapshot = isSqlite ? null : JSON.parse(readBackupFile(file).toString("utf8"));
const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
const PREFIX = `rehearsal_${stamp}_`;

// ------------------------------------------------------------------- Firestore

async function firestoreWrite(project, token, collection, docId, fields) {
  const url = new URL(`${documentsRoot(project)}/${collection}`);
  url.searchParams.set("documentId", docId);
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`write ${collection}/${docId}: ${res.status} ${(await res.text()).slice(0, 120)}`);
}

async function firestoreDelete(project, token, docPath) {
  const res = await fetch(`${documentsRoot(project)}/${docPath}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok && res.status !== 404) throw new Error(`delete ${docPath}: ${res.status}`);
}

/** Is there anything left in this collection? Used to make cleanup exhaustive. */
async function hasAny(project, token, collection) {
  const url = new URL(`${documentsRoot(project)}/${collection}`);
  url.searchParams.set("pageSize", "1");
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  return ((await res.json()).documents ?? []).length > 0;
}

async function listRehearsal(project, token) {
  const res = await fetch(
    `${documentsRoot(project)}:listCollectionIds`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ pageSize: 300 }),
    }
  );
  const ids = (await res.json()).collectionIds ?? [];
  return ids.filter((c) => c.startsWith("rehearsal_"));
}

async function restoreFirestore() {
  // accessToken() is async (since 2026-08-10). Without the await every request
  // carried "Bearer [object Promise]" and failed with 401.
  const token = await accessToken();
  const project = snapshot.project;
  if (emulatorHost()) console.log(`  target: Firestore emulator at ${emulatorHost()} (no live project is touched)`);

  if (clean) {
    const stale = await listRehearsal(project, token);
    if (!stale.length) return console.log(`Nothing to clean in ${project}.`);
    let removed = 0;
    for (const col of stale) {
      // Must paginate. A single page caps at a few hundred documents, so a
      // one-shot list silently left the tail behind — which for a cleanup
      // means stray rehearsal data sitting in a live project.
      let pageToken;
      do {
        const url = new URL(`${documentsRoot(project)}/${col}`);
        url.searchParams.set("pageSize", "300");
        if (pageToken) url.searchParams.set("pageToken", pageToken);
        const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
        const page = await res.json();
        for (const d of page.documents ?? []) {
          await firestoreDelete(project, token, d.name.split("/documents/")[1]);
          removed += 1;
        }
        // Deleting as we go shrinks the collection, so paging forward can skip
        // documents. Re-listing from the start until empty is the safe loop.
        pageToken = (page.documents ?? []).length ? undefined : page.nextPageToken;
      } while (pageToken || (await hasAny(project, token, col)));
    }
    return console.log(`Cleaned ${removed} rehearsal document(s) from ${stale.length} collection(s) in ${project}.`);
  }

  console.log(`Restoring ${path.basename(file)} into ${project}`);
  console.log(rehearse ? `  mode: REHEARSAL — writing to ${PREFIX}* only` : "  mode: OVERWRITE LIVE");

  const report = [];
  for (const [collection, docs] of Object.entries(snapshot.collections)) {
    // A rehearsal must be incapable of touching a live collection, so the
    // prefix is applied to the first path segment, not merely prepended.
    const target = rehearse ? `${PREFIX}${collection.replace(/\//g, "__")}` : collection;
    let written = 0;
    for (const d of docs) {
      const docId = d.name.split("/").pop();
      if (!rehearse) await firestoreDelete(project, token, `${target}/${docId}`);
      await firestoreWrite(project, token, target, docId, d.fields);
      written += 1;
    }
    report.push({ collection, target, expected: docs.length, written });
    console.log(`    ${collection.padEnd(24)} ${String(written).padStart(5)} / ${docs.length} written`);
  }

  const good = report.every((r) => r.written === r.expected);
  console.log(
    `\n${good ? "MATCH" : "MISMATCH"} — ${report.reduce((a, r) => a + r.written, 0)} of ` +
      `${report.reduce((a, r) => a + r.expected, 0)} documents restored across ${report.length} collections`
  );
  if (rehearse) console.log(`\nClean up with:\n  node scripts/restore.mjs ${path.basename(file)} --clean-rehearsal`);
  return good;
}

// -------------------------------------------------------------------- Postgres

async function restorePostgres() {
  const url = process.env.RESTORE_DB_URL;
  if (!url) die("Set RESTORE_DB_URL to the target database. Never point it at a live database for a rehearsal.");
  // A local rehearsal stack (the cloud rehearsal's Supabase on the runner) is
  // allowed as is; anything remote must be the Session pooler string.
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
  if (!local && hostStyle(url) !== "pooler") die("Use the Session pooler connection string.");

  const sql = connect(url);
  try {
    const schema = rehearse ? `${PREFIX}restore` : null;
    if (rehearse) {
      await sql`create schema if not exists ${sql(schema)}`;
      console.log(`Rehearsing into scratch schema "${schema}" — live tables are untouched.`);
    }
    const report = [];
    const entries = Object.entries(snapshot.tables);
    if (onlyTables.length) {
      const available = new Set(entries.map(([name]) => name));
      const missing = onlyTables.filter((name) => !available.has(name));
      if (missing.length) die(`Requested table is not in this backup: ${missing.join(", ")}`);
    }
    for (const [name, rows] of entries) {
      if (onlyTables.length && !onlyTables.includes(name)) continue;
      if (!Array.isArray(rows)) {
        throw new Error(`Cannot restore ${name}: the backup recorded a read error instead of table rows.`);
      }
      const [srcSchema, table] = name.split(".");
      const target = rehearse ? rehearsalTableName(name) : table;
      if (rehearse) {
        // Shape inferred from the snapshot itself, so a rehearsal needs no DDL
        // from the repo — which matters, because the repo's DDL is incomplete.
        const cols = rehearsalColumnNames(name, rows, snapshot.ddl?.columns);
        await sql.unsafe(
          `create table if not exists "${schema}"."${target}" (${cols.map((c) => `"${c}" jsonb`).join(", ")})`
        );
        await sql.unsafe(`truncate table "${schema}"."${target}"`);
        for (const row of rows) {
          await sql.unsafe(
            `insert into "${schema}"."${target}" (${cols.map((c) => `"${c}"`).join(",")}) values (${cols
              .map((_, i) => `$${i + 1}`)
              .join(",")})`,
            cols.map((c) => JSON.stringify(row[c] ?? null))
          );
        }
      } else {
        await sql`delete from ${sql(srcSchema)}.${sql(table)}`;
        for (const row of rows) await sql`insert into ${sql(srcSchema)}.${sql(table)} ${sql(row)}`;
      }
      const [{ n }] = rehearse
        ? await sql.unsafe(`select count(*)::int as n from "${schema}"."${target}"`)
        : await sql`select count(*)::int as n from ${sql(srcSchema)}.${sql(table)}`;
      report.push({ name, expected: rows.length, actual: n });
      console.log(`    ${name.padEnd(38)} ${String(n).padStart(6)} / ${rows.length} rows`);
    }
    const good = report.every((r) => r.actual === r.expected);
    console.log(`\n${good ? "MATCH" : "MISMATCH"} — ${report.length} tables restored`);
    if (rehearse) console.log(`\nClean up with:\n  drop schema "${schema}" cascade;`);
    return good;
  } finally {
    await sql.end({ timeout: 10 }).catch(() => {});
  }
}

// ----------------------------------------------------------------------- SQLite

/**
 * Where each SQLite source's LIVE file lives, and the launchd job that must
 * be stopped before it is safe to overwrite. Kept explicit here rather than
 * derived from the backup filename — a restore script should never guess a
 * destructive target path.
 */
const SQLITE_TARGETS = {
  "personal-plaud": {
    livePath: path.join(os.homedir(), "Projects", "personal-plaud", "data", "personal-plaud.db"),
    launchdLabel: "com.anthony.personal-plaud",
  },
};

/**
 * Match by known suffix, not by stripping a "daily-<date>-" prefix — the
 * date itself contains dashes (2026-08-01, or 2026-W31 for a weekly), so
 * parsing from the front is ambiguous. The set of real sources is small and
 * known (SQLITE_TARGETS), so matching from the back is unambiguous.
 */
function sourceFromFilename(file) {
  const base = path.basename(file).replace(/\.sqlite(\.enc)?$/, "");
  return Object.keys(SQLITE_TARGETS).find((key) => base.endsWith(`-${key}`)) ?? null;
}

/** Best-effort: is some process holding the file open right now? */
function isFileOpen(filePath) {
  try {
    const out = execFileSync("/usr/sbin/lsof", [filePath], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return out.trim().length > 0;
  } catch {
    return false; // lsof exits non-zero when nothing has it open — that's the good case
  }
}

async function restoreSqlite(file) {
  const source = sourceFromFilename(file);
  const target = SQLITE_TARGETS[source];
  if (!target) die(`Unknown SQLite source "${source}" — add it to SQLITE_TARGETS in this script first.`);

  const buffer = readBackupFile(file);
  const { integrityOk, tables } = inspectSqliteBuffer(buffer);
  const rows = Object.values(tables).reduce((a, b) => a + b, 0);
  console.log(`${path.basename(file)}: ${Object.keys(tables).length} tables, ${rows} rows, integrity_check: ${integrityOk ? "ok" : "FAILED"}`);
  if (!integrityOk) die("Refusing to restore a backup that failed its own integrity check.");

  if (clean) {
    // Also catches -wal/-shm sidecars left behind if the rehearsal file was
    // ever opened directly (e.g. `sqlite3 <path>` to look at it by hand).
    const scratch = fs
      .readdirSync(BACKUP_DIR)
      .filter((n) => n.startsWith(`rehearsal_`) && n.includes(`_${source}.db`));
    for (const n of scratch) fs.unlinkSync(path.join(BACKUP_DIR, n));
    console.log(`Cleaned ${scratch.length} rehearsal file(s).`);
    return true;
  }

  if (rehearse) {
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const scratchPath = path.join(BACKUP_DIR, `rehearsal_${stamp}_${source}.db`);
    fs.writeFileSync(scratchPath, buffer);
    fs.chmodSync(scratchPath, 0o600);
    console.log(`\nMATCH — wrote a full, integrity-checked copy to:\n  ${scratchPath}`);
    console.log(`This file was never near the live database. Open it with:\n  sqlite3 "${scratchPath}"`);
    console.log(`\nClean up with:\n  node scripts/restore.mjs ${path.basename(file)} --clean-rehearsal`);
    return true;
  }

  // --overwrite-live from here down.
  if (isFileOpen(target.livePath)) {
    die(
      `Refusing to overwrite ${target.livePath} — it is currently open by a running process.\n` +
        `Stop the service first:\n  launchctl bootout gui/$(id -u)/${target.launchdLabel}\n` +
        `Then re-run this restore, and reload the service afterwards:\n` +
        `  launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/${target.launchdLabel}.plist`
    );
  }
  if (fs.existsSync(target.livePath)) {
    const safety = `${target.livePath}.before-restore-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    fs.copyFileSync(target.livePath, safety);
    console.log(`Saved the current live file to:\n  ${safety}`);
  }
  const tmpTarget = `${target.livePath}.tmp-restore`;
  fs.writeFileSync(tmpTarget, buffer);
  fs.chmodSync(tmpTarget, 0o600);
  // WAL/SHM sidecars from the OLD file must not linger next to the new one —
  // they reference page mappings for a database that no longer exists there.
  fs.rmSync(`${target.livePath}-wal`, { force: true });
  fs.rmSync(`${target.livePath}-shm`, { force: true });
  fs.renameSync(tmpTarget, target.livePath);
  const finalCheck = inspectSqliteBuffer(fs.readFileSync(target.livePath));
  console.log(
    `\n${finalCheck.integrityOk ? "MATCH" : "MISMATCH"} — restored ${Object.values(finalCheck.tables).reduce((a, b) => a + b, 0)} rows to ${target.livePath}`
  );
  console.log(`\nRestart the service:\n  launchctl kickstart -k gui/$(id -u)/${target.launchdLabel}`);
  return finalCheck.integrityOk;
}

const ok = isSqlite
  ? await restoreSqlite(file)
  : snapshot.kind === "firestore"
    ? await restoreFirestore()
    : await restorePostgres();
process.exit(ok === false ? 1 : 0);
