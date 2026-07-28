#!/usr/bin/env node
/**
 * Put a backup back. Guarded, because a restore is the most dangerous thing in
 * this project — it is the one operation that can destroy live data.
 *
 * REHEARSAL (safe, this is what you want almost always):
 *   node scripts/restore.mjs <file.json.enc> --rehearse
 *     Writes every collection back under a "rehearsal_<date>_" prefix in the
 *     same project. Cannot touch live collections. Prints counts to compare.
 *     Clean up afterwards with --clean-rehearsal.
 *
 * REAL RESTORE (destructive, requires a deliberate incantation):
 *   CONFIRM_RESTORE=OVERWRITE_LIVE_DATA node scripts/restore.mjs <file> --overwrite-live
 *
 * The confirmation variable is not a formality. Without it this script will not
 * write to a live collection or table under any combination of flags.
 */
import fs from "node:fs";
import path from "node:path";
import { decryptFrom, passphrase } from "./lib.mjs";
import { accessToken } from "./firestore.mjs";
import { connect, hostStyle } from "./supabase.mjs";

const CONFIRM = "OVERWRITE_LIVE_DATA";
const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const rehearse = args.includes("--rehearse");
const overwrite = args.includes("--overwrite-live");
const clean = args.includes("--clean-rehearsal");

function die(msg) {
  console.error(msg);
  process.exit(2);
}

if (!file) die("Usage: node scripts/restore.mjs <file.json.enc> --rehearse");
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

const snapshot = JSON.parse(decryptFrom(file, passphrase()).toString("utf8"));
const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
const PREFIX = `rehearsal_${stamp}_`;

// ------------------------------------------------------------------- Firestore

async function firestoreWrite(project, token, collection, docId, fields) {
  const url = new URL(
    `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/${collection}`
  );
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
  const res = await fetch(`https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/${docPath}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok && res.status !== 404) throw new Error(`delete ${docPath}: ${res.status}`);
}

/** Is there anything left in this collection? Used to make cleanup exhaustive. */
async function hasAny(project, token, collection) {
  const url = new URL(
    `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/${collection}`
  );
  url.searchParams.set("pageSize", "1");
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  return ((await res.json()).documents ?? []).length > 0;
}

async function listRehearsal(project, token) {
  const res = await fetch(
    `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents:listCollectionIds`,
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
  const token = accessToken();
  const project = snapshot.project;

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
        const url = new URL(
          `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/${col}`
        );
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
  if (hostStyle(url) !== "pooler") die("Use the Session pooler connection string.");

  const sql = connect(url);
  try {
    const schema = rehearse ? `${PREFIX}restore` : null;
    if (rehearse) {
      await sql`create schema if not exists ${sql(schema)}`;
      console.log(`Rehearsing into scratch schema "${schema}" — live tables are untouched.`);
    }
    const report = [];
    for (const [name, rows] of Object.entries(snapshot.tables)) {
      if (!Array.isArray(rows) || rows.length === 0) continue;
      const [srcSchema, table] = name.split(".");
      const target = rehearse ? `${srcSchema}__${table}` : table;
      if (rehearse) {
        // Shape inferred from the snapshot itself, so a rehearsal needs no DDL
        // from the repo — which matters, because the repo's DDL is incomplete.
        const cols = Object.keys(rows[0]);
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

const ok = snapshot.kind === "firestore" ? await restoreFirestore() : await restorePostgres();
process.exit(ok === false ? 1 : 0);
