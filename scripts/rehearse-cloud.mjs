#!/usr/bin/env node
/**
 * Restore rehearsal for the cloud backup (spec P2-B section C). Never touches
 * a live database: Postgres goes into a local Supabase stack on the runner,
 * Firestore into the local emulator (scripts/rehearse-firestore.mjs).
 *
 *   node scripts/rehearse-cloud.mjs fetch    --out <dir>
 *       Newest verified run manifest and its files from Drive; every sha256
 *       checked against the manifest.
 *   node scripts/rehearse-cloud.mjs postgres --dir <dir> --db-url <local> [--admin-url <local>] [--self-test-mismatch]
 *       Restores both pg_dump files of every Postgres source and compares
 *       exact row counts and catalog counts with the manifest.
 *   node scripts/rehearse-cloud.mjs json     --dir <dir> --db-url <local>
 *       Runs restore.mjs --rehearse on each JSON snapshot (the old format stays proven).
 *   node scripts/rehearse-cloud.mjs report   --dir <dir> [--status success|failure]
 *       Counts-only job summary and the church-backup-rehearsal beat.
 *
 * Every database URL given here must point at this machine (localhost); the
 * script refuses anything else.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { APP_TAG, createDrive, getAccessToken } from "./drive-api.mjs";
import { sendBeat } from "./ops-beat.mjs";
import { MANAGED_DATA_EXCLUDED_TABLES, pgRunner, quoteIdent, readCatalog, redact, roleRestoreStatements } from "./pgdump.mjs";
import { connect } from "./supabase.mjs";

export const JOB = "church-backup-rehearsal";
const HERE = path.dirname(fileURLToPath(import.meta.url));

function argValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

export function assertLocalUrl(url) {
  let host;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  } catch {
    throw new Error("database URL is not a valid URL");
  }
  if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
    throw new Error("rehearsal database URL must point at this machine (localhost); never a live database");
  }
  return url;
}

// ------------------------------------------------------------------ fetch

/** Newest manifest that verified, by run time. */
export function pickManifest(files) {
  return files
    .filter((f) => f.appProperties?.source === "manifest" && f.appProperties?.verified === "1")
    .sort((a, b) => String(b.appProperties.ts ?? "").localeCompare(String(a.appProperties.ts ?? "")))[0] ?? null;
}

export async function fetchRun({ outDir, env = process.env, fetchImpl = fetch, log = console.log }) {
  const folderId = String(env.GDRIVE_FOLDER_ID ?? "").trim();
  if (!folderId) throw new Error("GDRIVE_FOLDER_ID is not set");
  const token = await getAccessToken({
    clientId: env.GDRIVE_CLIENT_ID,
    clientSecret: env.GDRIVE_CLIENT_SECRET,
    refreshToken: env.GDRIVE_REFRESH_TOKEN,
    fetchImpl,
  });
  const drive = createDrive({ token, fetchImpl });
  const listed = await drive.listFiles(
    `'${folderId}' in parents and trashed = false and appProperties has { key='${APP_TAG.key}' and value='${APP_TAG.value}' }`,
    "id,name,createdTime,appProperties",
  );
  const chosen = pickManifest(listed);
  if (!chosen) throw new Error("no verified run manifest found in the Drive folder");
  const manifest = JSON.parse((await drive.download(chosen.id)).toString("utf8"));

  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  let checked = 0;
  const problems = [];
  for (const file of manifest.files) {
    const buffer = await drive.download(file.driveId);
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    if (sha256 !== file.sha256 || buffer.length !== file.bytes) {
      problems.push(file.source);
      continue;
    }
    fs.writeFileSync(path.join(outDir, file.name), buffer, { mode: 0o600 });
    checked += 1;
  }
  fs.writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  const ok = problems.length === 0;
  const result = { step: "fetch", ok, runStartedAt: manifest.startedAt, tier: manifest.tier, files: manifest.files.length, checked, problems: problems.length };
  fs.writeFileSync(path.join(outDir, "results-fetch.json"), JSON.stringify(result, null, 2));
  log(`  ${ok ? "ok " : "!! "} fetched run of ${manifest.startedAt} (${manifest.tier}): ${checked}/${manifest.files.length} files match the manifest sha256`);
  return result;
}

// --------------------------------------------------------------- postgres

const BENIGN_RESTORE_ERRORS = [
  /schema "public" already exists/,
  // Supabase local stacks own these extension comments.
  /must be owner of extension/,
];

/** pg_restore stderr -> { real, benign } error counts (messages never logged raw). */
export function classifyRestoreErrors(stderr) {
  const lines = String(stderr).split("\n").filter((line) => /pg_restore: error:/.test(line));
  const benign = lines.filter((line) => BENIGN_RESTORE_ERRORS.some((re) => re.test(line)));
  const real = lines.filter((line) => !benign.includes(line));
  return { real: real.length, benign: benign.length, samples: real.slice(0, 5).map((line) => redact(line).slice(0, 200)) };
}

/** Count the data rows of one table in `pg_restore -f -` output. */
export function countCopyRows(sqlText, schema, table) {
  const lines = String(sqlText).split("\n");
  const header = new RegExp(`^COPY\\s+"?${schema}"?\\."?${table}"?\\s`);
  let rows = 0;
  let inside = false;
  for (const line of lines) {
    if (!inside && header.test(line)) {
      inside = true;
      continue;
    }
    if (inside) {
      if (line === "\\.") break;
      rows += 1;
    }
  }
  return rows;
}

/** Drop the cron job rows from a TOC list so no job is ever scheduled in the rehearsal stack. */
export function filterTocList(listText) {
  return String(listText)
    .split("\n")
    .map((line) => (/TABLE DATA\s+"?cron"?\s+"?job"?\s/.test(line) ? `;${line}` : line))
    .join("\n");
}

/** Compare manifest counts with the restored stack. Returns mismatch descriptions (names and numbers only). */
export function compareCounts({ expected, actual }) {
  const mismatches = [];
  for (const [table, rows] of Object.entries(expected.perTable)) {
    if (actual.perTable[table] !== rows) mismatches.push(`rows ${table}: expected ${rows}, got ${actual.perTable[table] ?? "missing"}`);
  }
  for (const key of ["tables", "functions", "triggers", "policies", "indexes", "views"]) {
    if (expected.app[key] !== actual.app[key]) mismatches.push(`${key}: expected ${expected.app[key]}, got ${actual.app[key]}`);
  }
  if ((expected.cronJobs ?? 0) !== (actual.cronJobs ?? 0)) mismatches.push(`cron jobs: expected ${expected.cronJobs ?? 0}, got ${actual.cronJobs ?? 0}`);
  if (expected.managedTriggers !== actual.managedTriggers) mismatches.push(`managed-table triggers: expected ${expected.managedTriggers}, got ${actual.managedTriggers}`);
  return mismatches;
}

export async function rehearsePostgres({ dir, dbUrl, adminUrl = dbUrl, selfTestMismatch = false, pg = pgRunner({ outDir: dir }), connectImpl = connect, log = console.log }) {
  assertLocalUrl(dbUrl);
  assertLocalUrl(adminUrl);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  const sources = Object.entries(manifest.counts.postgres ?? {});
  const results = [];

  for (const [name, counts] of sources) {
    const appFile = manifest.files.find((f) => f.source === `${name}-app`)?.name;
    const managedFile = manifest.files.find((f) => f.source === `${name}-managed`)?.name;
    if (!appFile || !managedFile) {
      results.push({ source: name, ok: false, problems: ["dump files missing from the manifest"] });
      continue;
    }
    const problems = [];
    const catalog = counts.catalog;

    // 1. A clean slate for the app schemas, and the extensions they use.
    const admin = connectImpl(adminUrl);
    try {
      for (const schema of catalog.schemas.app) {
        if (schema !== "public") await admin.unsafe(`drop schema if exists ${quoteIdent(schema)} cascade`);
      }
      for (const ext of catalog.extensions ?? []) {
        try {
          await admin.unsafe(`create schema if not exists ${quoteIdent(ext.schema)}`);
          await admin.unsafe(`create extension if not exists ${quoteIdent(ext.name)} with schema ${quoteIdent(ext.schema)}`);
        } catch {
          // An extension the local image lacks shows up below as a restore error.
        }
      }
      // Custom roles come from their recorded definitions (the dumps cannot hold
      // them). Every role first, then its settings and memberships, so a
      // membership never names a role that does not exist yet. No password is
      // recorded, so a login role comes back unable to sign in.
      const missingRoles = [];
      for (const definition of catalog.roleDefinitions ?? []) {
        const [{ n }] = await admin`select count(*)::int as n from pg_roles where rolname = ${definition.name}`;
        if (n === 0) missingRoles.push(definition);
      }
      for (const statement of roleRestoreStatements(missingRoles)) {
        try {
          await admin.unsafe(statement);
        } catch {
          problems.push("a custom role could not be recreated from its recorded definition");
        }
      }
    } finally {
      await admin.end({ timeout: 5 }).catch(() => {});
    }

    // 2. App schemas: schema plus data. Restored as the local stack's admin
    // role: the dump carries Supabase's default privileges for its own roles,
    // which the postgres role may not set. Ownership is not what is being
    // proven here (--no-owner); completeness is.
    const app = await pg.exec("pg_restore", ["--no-owner", pg.outPath(appFile)], { dbUrl: adminUrl, readOnly: true });
    const appErrors = classifyRestoreErrors(app.stderr);

    // 3. Managed data, cron job rows held back, replica mode so no trigger fires.
    const list = await pg.exec("pg_restore", ["--list", pg.outPath(managedFile)], { readOnly: true });
    const listName = `${managedFile}.list`;
    fs.writeFileSync(path.join(dir, listName), filterTocList(list.stdout), { mode: 0o600 });
    const managed = await pg.exec(
      "pg_restore",
      ["--no-owner", "--data-only", `--use-list=${pg.outPath(listName)}`, pg.outPath(managedFile)],
      { dbUrl: adminUrl, readOnly: true, extraEnv: { PGOPTIONS: "-c session_replication_role=replica" } },
    );
    const managedErrors = classifyRestoreErrors(managed.stderr);

    // 4. Cron jobs are counted from the dump itself, never loaded.
    const cronText = await pg.exec("pg_restore", ["--data-only", "--schema=cron", "--table=job", "--file=-", pg.outPath(managedFile)], { readOnly: true });
    const cronJobs = countCopyRows(cronText.stdout, "cron", "job");

    // 5. Triggers on managed tables, from their recorded definitions.
    const db = connectImpl(adminUrl);
    let managedTriggers = 0;
    try {
      for (const trigger of catalog.managedTriggers ?? []) {
        const [{ n }] = await db`
          select count(*)::int as n from pg_trigger t
          join pg_class c on c.oid = t.tgrelid join pg_namespace s on s.oid = c.relnamespace
          where s.nspname = ${trigger.schema} and c.relname = ${trigger.table} and t.tgname = ${trigger.name}`;
        if (n === 0) {
          try {
            await db.unsafe(trigger.definition);
          } catch {
            problems.push(`managed trigger could not be recreated (${trigger.schema}.${trigger.table})`);
            continue;
          }
        }
        managedTriggers += 1;
      }

      // 6. Counts.
      const restored = await readCatalog(db);
      const excluded = new Set(MANAGED_DATA_EXCLUDED_TABLES);
      const expectedPerTable = Object.fromEntries(
        Object.entries(counts.json.perTable).filter(([table, rows]) => rows !== null && !excluded.has(table)),
      );
      if (selfTestMismatch) {
        // Proves the comparison bites: one expected count is off by one.
        const first = Object.keys(expectedPerTable)[0];
        if (first) expectedPerTable[first] += 1;
      }
      const actualPerTable = {};
      for (const table of Object.keys(expectedPerTable)) {
        const [schema, ...rest] = table.split(".");
        try {
          const [{ n }] = await db.unsafe(`select count(*)::int as n from ${quoteIdent(schema)}.${quoteIdent(rest.join("."))}`);
          actualPerTable[table] = n;
        } catch {
          actualPerTable[table] = null;
        }
      }
      const mismatches = compareCounts({
        expected: { perTable: expectedPerTable, app: catalog.app, cronJobs: catalog.cronJobs, managedTriggers: (catalog.managedTriggers ?? []).length },
        actual: { perTable: actualPerTable, app: restored.counts.app, cronJobs, managedTriggers },
      });
      problems.push(...mismatches);
      if (appErrors.real) problems.push(`app restore: ${appErrors.real} error(s)`);
      if (managedErrors.real) problems.push(`managed data restore: ${managedErrors.real} error(s)`);
      if (app.code !== 0 && appErrors.real === 0 && appErrors.benign === 0) problems.push(`app restore exited ${app.code}`);

      const result = {
        source: name,
        ok: problems.length === 0,
        tables: Object.keys(expectedPerTable).length,
        rows: Object.values(actualPerTable).reduce((a, b) => a + (b ?? 0), 0),
        functions: restored.counts.app.functions,
        triggers: restored.counts.app.triggers,
        policies: restored.counts.app.policies,
        cronJobs,
        managedTriggers,
        restoreErrors: { app: appErrors.real, managed: managedErrors.real, benign: appErrors.benign + managedErrors.benign },
        problems: problems.slice(0, 20),
        errorSamples: [...appErrors.samples, ...managedErrors.samples].slice(0, 5),
      };
      results.push(result);
      log(
        `  ${result.ok ? "ok " : "!! "} ${name}: ${result.tables} tables, ${result.rows} rows, ${result.functions} functions, ` +
          `${result.triggers} triggers, ${result.policies} policies, ${cronJobs} cron jobs; restore errors ${appErrors.real + managedErrors.real} ` +
          `(${appErrors.benign + managedErrors.benign} benign)`,
      );
      for (const problem of result.problems) log(`       - ${problem}`);
    } finally {
      await db.end({ timeout: 5 }).catch(() => {});
    }
  }
  const ok = results.length > 0 && results.every((r) => r.ok);
  fs.writeFileSync(path.join(dir, "results-postgres.json"), JSON.stringify({ step: "postgres", ok, results }, null, 2));
  return { ok, results };
}

// ------------------------------------------------------------------- json

export function rehearseJson({ dir, dbUrl, log = console.log }) {
  assertLocalUrl(dbUrl);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  const results = [];
  for (const file of manifest.files.filter((f) => f.kind === "postgres-json")) {
    const run = spawnSync(process.execPath, [path.join(HERE, "restore.mjs"), path.join(dir, file.name), "--rehearse"], {
      env: { ...process.env, RESTORE_DB_URL: dbUrl },
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    const match = /(MATCH|MISMATCH) \u2014 (\d+) tables restored/.exec(run.stdout ?? "");
    const ok = run.status === 0 && match?.[1] === "MATCH";
    results.push({ source: file.source, ok, tables: match ? Number(match[2]) : 0 });
    log(`  ${ok ? "ok " : "!! "} ${file.source} JSON snapshot: ${match ? `${match[1]} across ${match[2]} tables` : `restore exited ${run.status}`}`);
  }
  const ok = results.length > 0 && results.every((r) => r.ok);
  fs.writeFileSync(path.join(dir, "results-json.json"), JSON.stringify({ step: "json", ok, results }, null, 2));
  return { ok, results };
}

// ----------------------------------------------------------------- report

export async function report({ dir, status, env = process.env, fetchImpl = fetch, log = console.log }) {
  const steps = ["fetch", "postgres", "json", "firestore"].map((step) => {
    const file = path.join(dir ?? "", `results-${step}.json`);
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return { step, ok: false, missing: true };
    }
  });
  const ok = status !== "failure" && steps.every((s) => s.ok);
  const lines = [`## Restore rehearsal: ${ok ? "green" : "RED"}`, "", "| Step | Result | Counts |", "|---|---|---|"];
  for (const s of steps) {
    let countsText = s.missing ? "did not run" : "";
    if (s.step === "fetch" && !s.missing) countsText = `${s.checked}/${s.files} files match sha256 (run of ${s.runStartedAt}, ${s.tier})`;
    if (s.step === "postgres" && !s.missing) {
      countsText = s.results.map((r) => `${r.source}: ${r.tables ?? 0} tables, ${r.rows ?? 0} rows, ${r.functions ?? 0} functions, ${r.triggers ?? 0} triggers, ${r.policies ?? 0} policies, ${r.cronJobs ?? 0} cron jobs, ${(r.problems ?? []).length} problems`).join("; ");
    }
    if (s.step === "json" && !s.missing) countsText = s.results.map((r) => `${r.source}: ${r.tables} tables ${r.ok ? "MATCH" : "MISMATCH"}`).join("; ");
    if (s.step === "firestore" && !s.missing) {
      countsText = s.results.map((r) => `${r.source}: ${r.documentsActual}/${r.documentsExpected} docs, ${r.fieldMismatches} field mismatches`).join("; ");
    }
    lines.push(`| ${s.step} | ${s.ok ? "ok" : "FAIL"} | ${countsText} |`);
  }
  const text = `${lines.join("\n")}\n`;
  log(text);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, text);
  const failed = steps.filter((s) => !s.ok).map((s) => s.step);
  await sendBeat({ job: JOB, status: ok ? "ok" : "fail", detail: ok ? "all counts equal" : `failed: ${failed.join(", ") || "job"}` }, { env, fetchImpl, log });
  return { ok, steps };
}

// ------------------------------------------------------------------- main

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const dir = argValue(args, "--dir") ?? argValue(args, "--out");
  if (!dir) throw new Error("--dir (or --out) is required");
  let ok;
  if (command === "fetch") ok = (await fetchRun({ outDir: dir })).ok;
  else if (command === "postgres") {
    ok = (await rehearsePostgres({
      dir,
      dbUrl: argValue(args, "--db-url"),
      adminUrl: argValue(args, "--admin-url") ?? argValue(args, "--db-url"),
      selfTestMismatch: args.includes("--self-test-mismatch"),
    })).ok;
  } else if (command === "json") ok = rehearseJson({ dir, dbUrl: argValue(args, "--db-url") }).ok;
  else if (command === "report") ok = (await report({ dir, status: argValue(args, "--status") })).ok;
  else throw new Error("command must be fetch, postgres, json or report");
  process.exit(ok ? 0 : 1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((error) => {
    console.error(`FAILED: ${redact(error?.message ?? error)}`);
    process.exit(1);
  });
}
