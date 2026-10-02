#!/usr/bin/env node
/**
 * Prove a backup is real: open it (decrypting an older .enc copy) and count what is inside.
 *
 *   node scripts/verify.mjs                  # verify today's newest of each source
 *   node scripts/verify.mjs <file.json>      # verify one specific file (.json, .sqlite, or an older .enc)
 *   node scripts/verify.mjs --all            # verify every file present
 *
 * Read-only. Safe to run against anything, any time. This is the script that
 * turns "we have backups" into "we have backups that open", which are not the
 * same claim.
 */
import fs from "node:fs";
import path from "node:path";
import { BACKUP_DIR, isChurchBackupName, readBackupFile } from "./lib.mjs";
import { inspectSqliteBuffer } from "./sqlite.mjs";

const args = process.argv.slice(2);

function pick() {
  const explicit = args.filter((a) => !a.startsWith("--"));
  if (explicit.length) return explicit;

  const all = fs
    .readdirSync(BACKUP_DIR)
    .filter((n) => isChurchBackupName(n))
    .sort();
  if (args.includes("--all")) return all.map((n) => path.join(BACKUP_DIR, n));

  // Newest file per source.
  const newest = new Map();
  for (const name of all) {
    const source = name.replace(/^(daily|weekly)-[^-]+-/, "").replace(/\.(json|sqlite)(\.enc)?$/, "");
    newest.set(source, name); // sorted ascending, so the last write wins
  }
  return [...newest.values()].map((n) => path.join(BACKUP_DIR, n));
}

const files = pick();
if (!files.length) {
  console.log(`No backups found in ${BACKUP_DIR}`);
  process.exit(1);
}

let bad = 0;

for (const file of files) {
  const label = path.basename(file);
  const size = (fs.statSync(file).size / 1024).toFixed(0);

  if (/\.sqlite(\.enc)?$/.test(file)) {
    let buffer;
    try {
      buffer = readBackupFile(file);
    } catch (e) {
      console.log(`\n${label}\n  UNREADABLE — ${e.message}`);
      bad += 1;
      continue;
    }
    const { integrityOk, tables } = inspectSqliteBuffer(buffer);
    console.log(`\n${label}  (${size} KB)`);
    let rows = 0;
    for (const [name, count] of Object.entries(tables).sort()) {
      rows += count;
      console.log(`    ${name.padEnd(24)} ${String(count).padStart(6)} rows`);
    }
    console.log(`    ${"TOTAL".padEnd(24)} ${String(rows).padStart(6)} rows in ${Object.keys(tables).length} tables`);
    console.log(`    integrity_check: ${integrityOk ? "ok" : "FAILED"}`);
    if (!integrityOk) {
      console.log("    WARNING: this database did not pass SQLite's own integrity check");
      bad += 1;
    }
    continue;
  }

  let snapshot;
  try {
    snapshot = JSON.parse(readBackupFile(file).toString("utf8"));
  } catch (e) {
    console.log(`\n${label}\n  UNREADABLE — ${e.message}`);
    bad += 1;
    continue;
  }

  console.log(`\n${label}  (${size} KB, taken ${snapshot.takenAt ?? "unknown"})`);
  console.log(`  ${snapshot.app ?? snapshot.project ?? snapshot.name}`);

  if (snapshot.kind === "firestore") {
    const entries = Object.entries(snapshot.collections ?? {});
    let docs = 0;
    for (const [name, list] of entries.sort()) {
      docs += list.length;
      console.log(`    ${name.padEnd(24)} ${String(list.length).padStart(5)} documents`);
    }
    console.log(`    ${"TOTAL".padEnd(24)} ${String(docs).padStart(5)} documents in ${entries.length} collections`);
    if (docs === 0) {
      console.log("    WARNING: zero documents — a backup of nothing is not a backup");
      bad += 1;
    }
  } else if (snapshot.kind === "postgres") {
    const entries = Object.entries(snapshot.tables ?? {});
    let rows = 0;
    let unreadable = 0;
    for (const [name, value] of entries.sort()) {
      if (value && value.__error) {
        console.log(`    ${name.padEnd(38)} ERROR ${value.__error}`);
        unreadable += 1;
        continue;
      }
      rows += value.length;
      console.log(`    ${name.padEnd(38)} ${String(value.length).padStart(6)} rows`);
    }
    const ddl = snapshot.ddl ?? {};
    console.log(
      `    ${"TOTAL".padEnd(38)} ${String(rows).padStart(6)} rows in ${entries.length} tables` +
        ` · DDL: ${ddl.columns?.length ?? 0} columns, ${ddl.views?.length ?? 0} views`
    );
    if (unreadable) {
      console.log(`    WARNING: ${unreadable} table(s) could not be read at backup time`);
      bad += 1;
    }
  } else {
    console.log(`  WARNING: unrecognised backup kind "${snapshot.kind}"`);
    bad += 1;
  }
}

console.log(
  `\n${bad ? `${bad} of ${files.length} file(s) FAILED verification` : `All ${files.length} file(s) open and contain data`}`
);
process.exit(bad ? 1 : 0);
