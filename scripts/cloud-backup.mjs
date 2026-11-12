#!/usr/bin/env node
/**
 * Cloud church backup (GitHub Actions, spec P2-B sections A, B, F, G).
 *
 *   node scripts/cloud-backup.mjs              # the nightly backup
 *   node scripts/cloud-backup.mjs --dry-run    # read and count only: no files, no uploads, no receipt
 *   node scripts/cloud-backup.mjs --bootstrap  # create the Drive app folder, prove one upload, print its id
 *
 * Sources: the four Firestore databases (REST, short-lived federated token in
 * FIRESTORE_ACCESS_TOKEN, read-only identity) and every configured Supabase
 * database (scripts/sources.mjs): a JSON snapshot (supabase.mjs, the format
 * the Mac job writes and restore.mjs rehearses) plus two pg_dump files
 * (pgdump.mjs).
 *
 * Destination: the app-created Drive folder GDRIVE_FOLDER_ID, by API with a
 * drive.file refresh token. Each file is verified against Drive's own size,
 * md5Checksum and sha256Checksum. The run manifest goes up last, only after
 * every data file verified. Retention (14 daily, 8 weekly, 12 monthly, 14
 * on-demand) trashes old copies only on a fully green run.
 *
 * Receipt: with RECEIPT=on and a fully green run, the version 1 LV Zion
 * receipt is sent exactly as the Mac job sends it today.
 *
 * Privacy: plaintext exists only in a mode-700 temp folder on the runner for
 * the length of the job and is removed at the end. Logs and the job summary
 * carry counts only. Nothing goes to GitHub artifacts or caches.
 *
 * Portable by design: this file and everything it imports must not load
 * scripts/lib.mjs, drive-state.mjs or any mac-* module (HOME paths, lockf,
 * osascript, the Drive mount). test/cloud-imports.test.mjs enforces it.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { APP_FOLDER_NAME, APP_TAG, FOLDER_MIME, createDrive, digests, getAccessToken, planRetention, sharingProblems, tierFor } from "./drive-api.mjs";
import { dumpFirestore } from "./firestore.mjs";
import { sendBeat } from "./ops-beat.mjs";
import { checkDumpUrl, dumpDatabase, pgDumpMajor, readCatalog, redact, rolesAreRecorded } from "./pgdump.mjs";
import { createReceipt, publishReceipt } from "./receipt.mjs";
import { CLOUD_POSTGRES_SOURCES, FIRESTORE_PROJECTS } from "./sources.mjs";
import { connect, dumpPostgres } from "./supabase.mjs";

export const JOB = "church-cloud-backup";
export const MANIFEST_FORMAT = "church-cloud-manifest";

/** Default Postgres reader: JSON snapshot plus catalog, one connection. */
export async function readPostgres(url) {
  const sql = connect(url);
  try {
    const snapshot = await dumpPostgres(sql);
    const catalog = await readCatalog(sql);
    return { snapshot, catalog };
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {});
  }
}

function stampOf(date) {
  const iso = date.toISOString();
  return `${iso.slice(0, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}Z`;
}

function errorText(error) {
  return redact(`${error?.code ?? error?.name ?? "Error"}: ${String(error?.message ?? error)}`).slice(0, 160);
}

/**
 * Run once. Every dependency is injectable so tests use mocks only.
 * Returns { ok, failures, results, files, receiptStatus, ... }.
 */
export async function runCloudBackup({
  env = process.env,
  argv = process.argv.slice(2),
  fetchImpl = fetch,
  readPostgresImpl = readPostgres,
  dumpDatabaseImpl = dumpDatabase,
  pgDumpMajorImpl = pgDumpMajor,
  now = () => new Date(),
  log = console.log,
  sleep,
  tmpRoot = env.RUNNER_TEMP || os.tmpdir(),
  driveOptions = {},
} = {}) {
  const dryRun = argv.includes("--dry-run") || env.DRY_RUN === "true" || env.DRY_RUN === "1";
  const bootstrap = argv.includes("--bootstrap") || env.BOOTSTRAP === "true" || env.BOOTSTRAP === "1";
  const receiptOn = String(env.RECEIPT ?? "off").toLowerCase() === "on";
  const scheduled = env.GITHUB_EVENT_NAME === "schedule";
  const started = now();
  const startedIso = started.toISOString();
  const stamp = stampOf(started);
  const date = startedIso.slice(0, 10);
  const tier = tierFor(started, { scheduled });
  const runId = randomUUID();
  const ghRunId = String(env.GITHUB_RUN_ID ?? "").trim() || runId;

  const results = [];
  const failures = [];
  const files = [];
  const counts = { firestore: {}, postgres: {} };
  let receiptStatus = receiptOn ? "not sent" : "off";
  let trashed = 0;
  let preaching;

  const record = (name, state, summary) => {
    results.push({ name, state, summary });
    if (state === "fail") failures.push(`${name}: ${summary}`);
    log(`${{ ok: "  ok ", fail: "  !! ", skip: "  .. " }[state] ?? "  .. "}${name.padEnd(28)} ${summary}`);
  };

  const beat = (status, detail) =>
    sendBeat({ job: JOB, status, detail, durationS: (now() - started) / 1000 }, { env, fetchImpl, log });

  log(`Cloud church backup ${startedIso}${dryRun ? "  [DRY RUN]" : ""}${bootstrap ? "  [BOOTSTRAP]" : ""} tier=${tier} receipt=${receiptOn ? "on" : "off"}`);
  await beat("start");

  const outDir = fs.mkdtempSync(path.join(tmpRoot, "church-cloud-"));
  fs.chmodSync(outDir, 0o700);

  try {
    // ------------------------------------------------------------- Drive auth
    const creds = {
      clientId: String(env.GDRIVE_CLIENT_ID ?? "").trim(),
      clientSecret: String(env.GDRIVE_CLIENT_SECRET ?? "").trim(),
      refreshToken: String(env.GDRIVE_REFRESH_TOKEN ?? "").trim(),
    };
    const haveDrive = Boolean(creds.clientId && creds.clientSecret && creds.refreshToken);
    let folderId = String(env.GDRIVE_FOLDER_ID ?? "").trim();
    let drive;

    if (haveDrive) {
      try {
        const token = await getAccessToken({ ...creds, fetchImpl });
        drive = createDrive({ token, fetchImpl, ...(sleep ? { sleep } : {}), ...driveOptions });
      } catch (error) {
        record("drive", "fail", errorText(error));
      }
    } else if (!dryRun || bootstrap) {
      record("drive", "fail", "GDRIVE_CLIENT_ID, GDRIVE_CLIENT_SECRET and GDRIVE_REFRESH_TOKEN must be set");
    } else {
      record("drive", "skip", "no Drive credentials (dry run continues without Drive)");
    }

    if (bootstrap) {
      if (drive) await runBootstrap({ drive, folderId, record, log, env });
      return await finish();
    }

    if (drive) {
      if (!folderId) {
        if (!dryRun) record("drive folder", "fail", "GDRIVE_FOLDER_ID is not set; run the workflow once with bootstrap");
      } else {
        try {
          const folder = await drive.getFile(folderId, "id,mimeType,trashed");
          if (folder.mimeType !== FOLDER_MIME || folder.trashed) throw new Error("not a live folder");
          const problems = sharingProblems(await drive.listPermissions(folderId), { ownerEmail: env.GDRIVE_OWNER_EMAIL });
          if (problems.length) record("drive sharing", "fail", `folder sharing check failed: ${problems.join("; ")}`);
          else record("drive sharing", "ok", "folder is private to its owner");
        } catch (error) {
          record("drive folder", "fail", `folder not reachable by this app (${errorText(error)})`);
        }
      }
    }
    // A sharing or folder failure stops before any data is read or written.
    if (!dryRun && failures.length) return await finish();

    // -------------------------------------------------------------- Firestore
    const firestoreToken = String(env.FIRESTORE_ACCESS_TOKEN ?? "").trim();
    for (const { project, app } of FIRESTORE_PROJECTS) {
      if (!firestoreToken) {
        record(project, "fail", "FIRESTORE_ACCESS_TOKEN is not set (Workload Identity step)");
        continue;
      }
      try {
        const snapshot = await dumpFirestore(project, firestoreToken, { fetchImpl });
        const perCollection = Object.fromEntries(Object.entries(snapshot.collections).map(([name, docs]) => [name, docs.length]));
        counts.firestore[project] = { ...snapshot.counts, perCollection };
        const summary = `${snapshot.counts.collections} collections, ${snapshot.counts.documents} documents`;
        if (dryRun) {
          record(project, "ok", `${summary} (dry run)`);
          continue;
        }
        const name = `${stamp}-${project}.json`;
        const payload = Buffer.from(
          JSON.stringify({ kind: "firestore", version: 1, project, app, takenAt: now().toISOString(), ...snapshot }),
          "utf8",
        );
        writePrivate(path.join(outDir, name), payload);
        files.push({ name, source: project, kind: "firestore-json", mimeType: "application/json" });
        record(project, "ok", summary);
      } catch (error) {
        record(project, "fail", errorText(error));
      }
    }

    // --------------------------------------------------------------- Postgres
    for (const source of CLOUD_POSTGRES_SOURCES) {
      const url = String(env[source.env] ?? "").trim();
      if (!url) {
        if (source.required) record(source.name, "fail", `${source.env} is not set`);
        else record(source.name, "skip", `${source.env} not set (optional source)`);
        continue;
      }
      try {
        // Session pooler only (the direct host is IPv6-only, the transaction
        // pooler cannot serve pg_dump); a localhost URL is allowed for tests.
        checkDumpUrl(url);
        const { snapshot, catalog } = await readPostgresImpl(url);
        const unreadable = Object.values(snapshot.tables).filter((v) => v && v.__error).length;
        const perTable = Object.fromEntries(Object.entries(snapshot.tables).map(([name, rows]) => [name, Array.isArray(rows) ? rows.length : null]));
        counts.postgres[source.name] = {
          json: { ...snapshot.counts, unreadable, perTable },
          catalog: {
            serverMajor: catalog.serverMajor,
            schemas: catalog.schemas,
            extensions: catalog.extensions,
            customRoles: catalog.customRoles,
            roleDefinitions: catalog.roleDefinitions ?? [],
            managedTriggers: catalog.managedTriggers ?? [],
            ...catalog.counts,
          },
        };
        const summary =
          `${snapshot.counts.tables} tables, ${snapshot.counts.rows} rows, ${snapshot.counts.skipped} skipped by policy; ` +
          `${catalog.schemas.app.length} app schemas, ${catalog.counts.app.functions} functions, ${catalog.counts.app.triggers} triggers, ` +
          `${catalog.counts.app.policies} policies, ${catalog.counts.cronJobs ?? 0} cron jobs` +
          (catalog.customRoles.length ? `, ${catalog.customRoles.length} custom roles recorded` : "");
        if (unreadable) throw new Error(`${unreadable} table(s) unreadable`);
        if (!rolesAreRecorded(catalog)) throw new Error(`${catalog.customRoles.length} custom role(s) present without a recorded definition; pg_dump cannot capture roles`);

        if (dryRun) {
          const tool = await pgDumpMajorImpl({ outDir });
          if (tool.major < catalog.serverMajor) throw new Error(`pg_dump ${tool.major} is older than the server (${catalog.serverMajor})`);
          record(source.name, "ok", `${summary}; pg_dump ${tool.major} (dry run)`);
          continue;
        }

        const jsonName = `${stamp}-${source.name}.json`;
        const completedAt = now().toISOString();
        writePrivate(
          path.join(outDir, jsonName),
          Buffer.from(JSON.stringify({ kind: "postgres", version: 1, name: source.name, ref: source.ref, app: source.app, takenAt: completedAt, ...snapshot }), "utf8"),
        );
        files.push({ name: jsonName, source: source.name, kind: "postgres-json", mimeType: "application/json" });

        const dumps = await dumpDatabaseImpl({ dbUrl: url, outDir, prefix: `${stamp}-${source.name}`, catalog, env });
        counts.postgres[source.name].pgDump = {
          version: dumps.pgDumpVersion,
          outputs: dumps.outputs.map((o) => ({ kind: o.kind, tocEntries: o.tocEntries, excludedTableData: o.excludedTableData })),
        };
        for (const output of dumps.outputs) {
          files.push({ name: output.file, source: `${source.name}-${output.kind}`, kind: `pg-dump-${output.kind}`, mimeType: "application/octet-stream" });
        }
        if (source.receipt) {
          preaching = { source: source.name, file: path.join(outDir, jsonName), completedAt, counts: { ...snapshot.counts } };
        }
        record(source.name, "ok", `${summary}; 2 dumps (${dumps.outputs.map((o) => `${o.kind} ${o.tocEntries} entries`).join(", ")})`);
      } catch (error) {
        record(source.name, "fail", errorText(error));
      }
    }

    if (dryRun) return await finish();

    // ----------------------------------------------------- upload and verify
    const appProperties = (source) => ({ [APP_TAG.key]: APP_TAG.value, source, date, tier, run: ghRunId, ts: startedIso });
    let verified = 0;
    for (const file of files) {
      const buffer = fs.readFileSync(path.join(outDir, file.name));
      Object.assign(file, digests(buffer));
      try {
        file.driveId = await drive.uploadBuffer({ name: file.name, parentId: folderId, buffer, mimeType: file.mimeType, appProperties: appProperties(file.source) });
        const check = await drive.verify(file.driveId, file);
        file.verified = check.ok;
        if (!check.ok) {
          record(`upload ${file.source}`, "fail", `Drive copy does not match (size ${check.size}, md5 ${check.md5}, sha256 ${check.sha256})`);
          continue;
        }
        await drive.setAppProperties(file.driveId, { verified: "1" });
        verified += 1;
      } catch (error) {
        file.verified = false;
        record(`upload ${file.source}`, "fail", errorText(error));
      }
    }
    if (files.length) {
      record("drive upload", verified === files.length ? "ok" : "fail", `${verified}/${files.length} files verified by size, md5 and sha256`);
    }

    // The manifest goes up last, and only when every data file verified.
    let manifestVerified = false;
    if (files.length && verified === files.length) {
      const manifest = {
        format: MANIFEST_FORMAT,
        version: 1,
        runId,
        githubRunId: env.GITHUB_RUN_ID ?? null,
        gitSha: env.GITHUB_SHA ?? null,
        event: env.GITHUB_EVENT_NAME ?? null,
        tier,
        startedAt: startedIso,
        completedAt: now().toISOString(),
        sourcesFailed: failures.length,
        files: files.map(({ name, source, kind, bytes, md5, sha256, driveId }) => ({ name, source, kind, bytes, md5, sha256, driveId })),
        counts,
      };
      const name = `${stamp}-manifest.json`;
      const buffer = Buffer.from(JSON.stringify(manifest, null, 2), "utf8");
      const local = digests(buffer);
      try {
        const id = await drive.uploadBuffer({ name, parentId: folderId, buffer, mimeType: "application/json", appProperties: appProperties("manifest") });
        const check = await drive.verify(id, local);
        if (!check.ok) throw new Error("manifest copy does not match");
        await drive.setAppProperties(id, { verified: "1" });
        manifestVerified = true;
        record("manifest", "ok", `${files.length} files listed, verified on Drive`);
      } catch (error) {
        record("manifest", "fail", errorText(error));
      }
    } else if (files.length) {
      record("manifest", "skip", "not uploaded: not every data file verified");
    }

    // ----------------------------------------------------------- retention
    const green = failures.length === 0 && manifestVerified;
    if (green) {
      try {
        const listed = await drive.listFiles(
          `'${folderId}' in parents and trashed = false and appProperties has { key='${APP_TAG.key}' and value='${APP_TAG.value}' }`,
          "id,name,createdTime,appProperties",
        );
        for (const file of planRetention(listed)) {
          await drive.trash(file.id);
          trashed += 1;
        }
        record("retention", "ok", `${trashed} old file(s) moved to Drive trash (14 daily, 8 weekly, 12 monthly, 14 on-demand kept)`);
      } catch (error) {
        record("retention", "fail", errorText(error));
      }
    } else {
      log("  .. retention skipped: the run is not fully green");
    }

    // -------------------------------------------------------------- receipt
    if (receiptOn) {
      // A failure of a source marked `receipt: false` in sources.mjs (the new
      // LV Zion app's database) makes the night red but must never withhold
      // the old app's receipt: adding a backup source may not change how the
      // old app behaves. Retention above still waits for a fully green night.
      const nonReceiptSources = CLOUD_POSTGRES_SOURCES.filter((s) => s.receipt === false).map((s) => s.name);
      const receiptBlocking = failures.filter((f) => !nonReceiptSources.some((n) => f.startsWith(`${n}: `)));
      if (receiptBlocking.length === 0 && manifestVerified && preaching) {
        try {
          const receipt = createReceipt({
            runId,
            completedAt: preaching.completedAt,
            snapshot: preaching.counts,
            sourceBackup: { source: preaching.source },
            allSourcesComplete: true,
            encryptedPath: preaching.file,
            offsite: { ok: true, total: verified + 1, pending: 0, verifiedByRead: verified + 1, verifiedByLedger: 0 },
            now: now(),
          });
          const delivery = await publishReceipt(receipt, { env, fetchImpl, ...(sleep ? { sleep } : {}) });
          if (delivery.ok) {
            receiptStatus = `delivered (${delivery.attempts} attempt${delivery.attempts === 1 ? "" : "s"})`;
            record("receipt", "ok", `receipt ${receiptStatus}`);
          } else {
            receiptStatus = `missing delivery (${delivery.reason})`;
            record("receipt", "fail", `receipt ${receiptStatus}; the repair gate stays blocked`);
          }
        } catch (error) {
          receiptStatus = "missing delivery (publisher error)";
          record("receipt", "fail", `receipt ${receiptStatus}: ${errorText(error)}`);
        }
      } else {
        receiptStatus = "not sent (run not fully green)";
        log("  .. receipt not sent: the run is not fully green");
      }
    }

    return await finish();
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }

  async function finish() {
    const ok = failures.length === 0;
    const okSources = results.filter((r) => r.state === "ok").length;
    const detail = dryRun
      ? `dry run: ${okSources} ok, ${failures.length} failed`
      : bootstrap
        ? `bootstrap: ${ok ? "ok" : `${failures.length} failed`}`
        : `${files.filter((f) => f.verified).length}/${files.length} files verified, ${failures.length} failed, ${trashed} trashed, receipt ${receiptStatus}`;
    log(`\n${ok ? "Complete" : "FAILED"}: ${detail}`);
    if (!ok) for (const failure of failures) log(`  - ${failure}`);
    writeSummary(env, { ok, dryRun, bootstrap, tier, results, files, counts, receiptStatus, trashed });
    await beat(ok ? "ok" : "fail", detail);
    return { ok, failures, results, files, counts, receiptStatus, trashed, tier, dryRun, bootstrap };
  }
}

async function runBootstrap({ drive, folderId, record, log, env }) {
  try {
    let folder;
    if (folderId) {
      folder = await drive.getFile(folderId, "id,name,mimeType,trashed");
      if (folder.mimeType !== FOLDER_MIME || folder.trashed) throw new Error("GDRIVE_FOLDER_ID is not a live folder this app created");
      record("drive folder", "ok", "existing app folder found (GDRIVE_FOLDER_ID)");
    } else {
      folder = await drive.findAppFolder(APP_FOLDER_NAME);
      if (folder) record("drive folder", "ok", `"${APP_FOLDER_NAME}" already exists (created by this app earlier)`);
      else {
        folder = await drive.createFolder(APP_FOLDER_NAME);
        record("drive folder", "ok", `created "${APP_FOLDER_NAME}" at My Drive root`);
      }
    }
    const problems = sharingProblems(await drive.listPermissions(folder.id), { ownerEmail: env.GDRIVE_OWNER_EMAIL });
    if (problems.length) record("drive sharing", "fail", problems.join("; "));
    else record("drive sharing", "ok", "folder is private to its owner");

    const buffer = Buffer.from(`church-data cloud bootstrap check ${new Date().toISOString()}\n`, "utf8");
    const local = digests(buffer);
    const id = await drive.uploadBuffer({
      name: "bootstrap-check.txt",
      parentId: folder.id,
      buffer,
      mimeType: "text/plain",
      appProperties: { [APP_TAG.key]: APP_TAG.value, source: "bootstrap", tier: "check" },
    });
    const check = await drive.verify(id, local);
    if (!check.ok) record("bootstrap upload", "fail", "test file did not match on Drive");
    else record("bootstrap upload", "ok", "test file matched Drive's size, md5 and sha256");
    await drive.trash(id);

    log("\nNext: set the repository variable (a folder id is not a secret):");
    log(`  gh variable set GDRIVE_FOLDER_ID -R lovelaceaml-hub/church-data-backup --body ${folder.id}`);
    log(`Then drag "${APP_FOLDER_NAME}" into My Drive/Automation/Backups (the app keeps access after a move).`);
    writeLine(env, `GDRIVE_FOLDER_ID for the repository variable: \`${folder.id}\``);
  } catch (error) {
    record("bootstrap", "fail", errorText(error));
  }
}

function writePrivate(file, buffer) {
  fs.writeFileSync(file, buffer, { mode: 0o600 });
}

function writeLine(env, line) {
  if (!env.GITHUB_STEP_SUMMARY) return;
  try {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n`);
  } catch {
    /* summary is best effort */
  }
}

/** Job summary: counts only. No file ids, no paths, no rows, no URLs. */
function writeSummary(env, { ok, dryRun, bootstrap, tier, results, files, counts, receiptStatus, trashed }) {
  const lines = [];
  lines.push(`## Cloud church backup: ${ok ? "green" : "RED"}${dryRun ? " (dry run)" : ""}${bootstrap ? " (bootstrap)" : ""}`);
  lines.push("");
  if (!bootstrap) {
    lines.push(`Tier: ${tier}. Files verified on Drive: ${files.filter((f) => f.verified).length}/${files.length}. Trashed by retention: ${trashed}. Receipt: ${receiptStatus}.`);
    lines.push("");
    lines.push("| Source | Result | Counts |");
    lines.push("|---|---|---|");
    for (const [project, c] of Object.entries(counts.firestore)) {
      lines.push(`| ${project} | ${stateOf(results, project)} | ${c.collections} collections, ${c.documents} documents |`);
    }
    for (const [name, c] of Object.entries(counts.postgres)) {
      const cat = c.catalog;
      lines.push(
        `| ${name} | ${stateOf(results, name)} | ${c.json.tables} tables, ${c.json.rows} rows, ${c.json.skipped} skipped; ` +
          `${cat.app.functions} functions, ${cat.app.triggers} triggers, ${cat.app.policies} policies, ${cat.cronJobs ?? 0} cron jobs |`,
      );
    }
    lines.push("");
  }
  const failed = results.filter((r) => r.state === "fail");
  if (failed.length) {
    lines.push("Failures:");
    for (const r of failed) lines.push(`- ${r.name}: ${r.summary}`);
    lines.push("");
  }
  writeLine(env, lines.join("\n"));
}

function stateOf(results, name) {
  return results.find((r) => r.name === name)?.state ?? "n/a";
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  let outcome;
  try {
    outcome = await runCloudBackup();
  } catch (error) {
    console.error(`FAILED: ${errorText(error)}`);
    await sendBeat({ job: JOB, status: "fail", detail: "crashed" });
    process.exit(1);
  }
  process.exit(outcome.ok ? 0 : 1);
}
