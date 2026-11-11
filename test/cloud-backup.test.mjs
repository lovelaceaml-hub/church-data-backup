import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runCloudBackup } from "../scripts/cloud-backup.mjs";
import { BEAT_URL, RECEIPT_URL, createFakeGoogle } from "./fixtures/fake-google.mjs";

const DB_URL = "postgresql://postgres.abcdefgh:synthetic-db-password@aws-0-us-west-1.pooler.supabase.com:5432/postgres";
const REFRESH = "synthetic-refresh-token-never-printed";
const RECEIPT_SECRET = "synthetic-receipt-secret-never-printed";

const FIRESTORE = {
  "lv-zion-duties": { duties: [{ id: "a", fields: { n: { integerValue: "1" } } }, { id: "b", fields: {} }] },
  "lv-wm-prayer": { members: [{ id: "m1", fields: { name: { stringValue: "Synthetic" } } }] },
  "lvz-rooms": { rooms: [{ id: "r1", fields: {} }] },
  "lvz-tours-2026": {},
};

function snapshotAndCatalog() {
  return {
    snapshot: {
      readAs: "postgres",
      tables: { "public.songs": [{ id: 1 }, { id: 2 }], "auth.users": [{ id: "u1" }] },
      ddl: { columns: [], constraints: [], views: [], sequences: [] },
      counts: { tables: 2, rows: 3, skipped: 4 },
      skipped: ["mothers_love.display_sessions"],
    },
    catalog: {
      serverMajor: 17,
      schemas: { app: ["mothers_love", "public"], managed: ["auth", "cron", "storage"] },
      tables: [],
      extensions: [{ name: "pg_cron", schema: "pg_catalog" }],
      customRoles: [],
      managedTriggers: [],
      counts: { tablesPerSchema: { public: 1 }, app: { tables: 1, functions: 3, triggers: 2, policies: 1, indexes: 1, views: 0 }, perSchema: {}, managed: { policies: 0, triggers: 0 }, cronJobs: 3 },
    },
  };
}

async function fakeDumps({ outDir, prefix }) {
  const outputs = [];
  for (const kind of ["app", "managed"]) {
    const file = `${prefix}-${kind}.dump`;
    fs.writeFileSync(path.join(outDir, file), Buffer.from(`PGDMP synthetic ${kind}`));
    outputs.push({ file, kind, tocEntries: 5, path: path.join(outDir, file) });
  }
  return { pgDumpVersion: "pg_dump (PostgreSQL) 17.6", outputs };
}

function setup({ env: extraEnv = {}, fakeOptions = {}, now = "2026-10-06T10:23:00.000Z" } = {}) {
  const fake = createFakeGoogle({ firestore: FIRESTORE, ...fakeOptions });
  const folderId = "f0000";
  fake.state.files.set(folderId, { id: folderId, name: "church-data (cloud)", mimeType: "application/vnd.google-apps.folder", parents: ["root"], appProperties: {}, trashed: false });
  fake.state.nextId = 1;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-backup-test-"));
  const summary = path.join(tmpRoot, "summary.md");
  const env = {
    GDRIVE_CLIENT_ID: "client-id",
    GDRIVE_CLIENT_SECRET: "client-secret",
    GDRIVE_REFRESH_TOKEN: REFRESH,
    GDRIVE_FOLDER_ID: folderId,
    FIRESTORE_ACCESS_TOKEN: "synthetic-federated-token",
    SUPABASE_DB_URL_PREACHING: DB_URL,
    LV_ZION_BACKUP_RECEIPT_ENDPOINT: RECEIPT_URL,
    LV_ZION_BACKUP_RECEIPT_SECRET: RECEIPT_SECRET,
    OPS_BEAT_URL: BEAT_URL,
    OPS_TOKEN_CLOUD: "synthetic-ops-token",
    GITHUB_EVENT_NAME: "schedule",
    GITHUB_RUN_ID: "123456",
    GITHUB_SHA: "abc123",
    GITHUB_STEP_SUMMARY: summary,
    ...extraEnv,
  };
  const logs = [];
  let clock = Date.parse(now);
  const options = {
    env,
    argv: [],
    fetchImpl: fake.fetchImpl,
    readPostgresImpl: async () => snapshotAndCatalog(),
    dumpDatabaseImpl: fakeDumps,
    pgDumpMajorImpl: async () => ({ major: 17, version: "pg_dump (PostgreSQL) 17.6" }),
    now: () => new Date((clock += 1000)),
    log: (line) => logs.push(String(line)),
    sleep: async () => {},
    tmpRoot,
    driveOptions: { pollDelayMs: 0 },
  };
  return { fake, env, logs, options, tmpRoot, summary, folderId };
}

function assertNoSecrets(text) {
  for (const secret of ["synthetic-db-password", REFRESH, RECEIPT_SECRET, "client-secret", "synthetic-ops-token", "synthetic-federated-token"]) {
    assert.ok(!text.includes(secret), `leaked ${secret}`);
  }
}

test("a green night uploads every file, verifies it on Drive, puts the manifest last, and beats ok", async () => {
  const { fake, options, logs, summary, tmpRoot } = setup({ env: { RECEIPT: "off" } });
  const result = await runCloudBackup(options);
  assert.equal(result.ok, true, result.failures.join("; "));
  const uploaded = [...fake.state.files.values()].filter((f) => f.bytes);
  assert.equal(uploaded.length, 8, "4 Firestore + JSON + 2 dumps + manifest");
  assert.ok(uploaded.every((f) => f.appProperties.verified === "1"));
  assert.ok(uploaded.every((f) => f.appProperties.cdb === "v1" && f.appProperties.tier === "daily" && f.appProperties.run === "123456"));
  assert.equal(uploaded.at(-1).appProperties.source, "manifest");
  assert.match(uploaded.at(-1).name, /^2026-10-06T1023Z-manifest\.json$/);
  const manifest = JSON.parse(uploaded.at(-1).bytes.toString());
  assert.equal(manifest.files.length, 7);
  assert.equal(manifest.counts.firestore["lv-zion-duties"].documents, 2);
  assert.deepEqual(manifest.counts.postgres["supabase-preaching"].json.perTable, { "public.songs": 2, "auth.users": 1 });
  assert.equal(manifest.counts.postgres["supabase-preaching"].catalog.cronJobs, 3);
  assert.equal(manifest.gitSha, "abc123");
  assert.equal(result.receiptStatus, "off");
  assert.equal(fake.state.receipts.length, 0);
  assert.deepEqual(fake.state.beats.map((b) => b.body.status), ["start", "ok"]);
  assert.ok(fake.state.beats.every((b) => b.body.job === "church-cloud-backup" && b.body.host === "gha" && b.token === "synthetic-ops-token"));
  assert.ok(fake.state.authHeaders.has("Bearer synthetic-federated-token"));
  assert.deepEqual(fs.readdirSync(tmpRoot).filter((n) => n.startsWith("church-cloud-")), [], "plaintext folder removed");
  const summaryText = fs.readFileSync(summary, "utf8");
  assert.match(summaryText, /green/);
  assert.match(summaryText, /lv-zion-duties \| ok \| 1 collections, 2 documents/);
  assertNoSecrets(summaryText + logs.join("\n") + JSON.stringify(fake.state.beats.map((b) => b.body)));
});

test("RECEIPT=on sends the unchanged version 1 receipt once the run is fully green", async () => {
  const { fake, options } = setup({ env: { RECEIPT: "on" } });
  const result = await runCloudBackup(options);
  assert.equal(result.ok, true, result.failures.join("; "));
  assert.equal(fake.state.receipts.length, 1);
  const { body, idempotencyKey } = fake.state.receipts[0];
  assert.equal(body.format, "lv-zion-backup-receipt");
  assert.equal(body.version, 1);
  assert.equal(body.source, "supabase-preaching");
  assert.deepEqual(body.counts, { tables: 2, rows: 3, skipped: 4 });
  assert.deepEqual(body.offsite, { verified: true, encryptedFileCount: 8 });
  assert.equal(body.runId, idempotencyKey);
  const json = [...fake.state.files.values()].find((f) => f.name.endsWith("-supabase-preaching.json"));
  assert.equal(body.encrypted.sha256, json.sha256Checksum);
  assert.equal(body.encrypted.bytes, json.bytes.length);
  assert.match(result.receiptStatus, /^delivered \(1 attempt\)$/);
});

test("retention trashes copies older than 14 verified dailies of the same source, only on a green night", async () => {
  const { fake, options, folderId } = setup();
  for (let day = 1; day <= 15; day += 1) {
    const id = `old${day}`;
    fake.state.files.set(id, { id, name: `old-${day}.json`, parents: [folderId], trashed: false, appProperties: { cdb: "v1", source: "lvz-rooms", tier: "daily", verified: "1", ts: `2026-09-${String(day).padStart(2, "0")}T10:23:00.000Z` } });
  }
  const result = await runCloudBackup(options);
  assert.equal(result.ok, true);
  const trashed = [...fake.state.files.values()].filter((f) => f.trashed).map((f) => f.id).sort();
  assert.deepEqual(trashed, ["old1", "old2"], "tonight's copy plus 14 old ones: the two oldest go to the trash");
});

test("a shared folder stops the run before any data is read or written", async () => {
  const { fake, options } = setup({ fakeOptions: { permissions: [{ id: "o", type: "user", role: "owner" }, { id: "anyoneWithLink", type: "anyone", role: "reader" }] } });
  const result = await runCloudBackup(options);
  assert.equal(result.ok, false);
  assert.match(result.failures.join(), /sharing check failed/);
  assert.equal([...fake.state.files.values()].filter((f) => f.bytes).length, 0);
  assert.ok(!fake.state.calls.some((c) => c.includes("firestore.googleapis.com")));
  assert.deepEqual(fake.state.beats.map((b) => b.body.status), ["start", "fail"]);
});

test("a Drive copy that does not match turns the night red: no manifest, no retention, no receipt", async () => {
  const { fake, options, folderId } = setup({ env: { RECEIPT: "on" }, fakeOptions: { corrupt: (name) => name.endsWith("-lvz-rooms.json") } });
  for (let day = 1; day <= 20; day += 1) {
    fake.state.files.set(`old${day}`, { id: `old${day}`, parents: [folderId], trashed: false, appProperties: { cdb: "v1", source: "lv-wm-prayer", tier: "daily", verified: "1", ts: `2026-09-${String(day).padStart(2, "0")}` } });
  }
  const result = await runCloudBackup(options);
  assert.equal(result.ok, false);
  assert.match(result.failures.join(), /upload lvz-rooms: Drive copy does not match/);
  assert.ok(![...fake.state.files.values()].some((f) => f.appProperties?.source === "manifest"));
  assert.equal([...fake.state.files.values()].filter((f) => f.trashed).length, 0);
  assert.equal(fake.state.receipts.length, 0);
  assert.equal(result.receiptStatus, "not sent (run not fully green)");
});

test("one failing source does not lose the others, but the night is red and sends no receipt", async () => {
  const { fake, options } = setup({ env: { RECEIPT: "on" } });
  options.readPostgresImpl = async () => { throw new Error(`connect failed for ${DB_URL}`); };
  const result = await runCloudBackup(options);
  assert.equal(result.ok, false);
  const failure = result.failures.find((f) => f.startsWith("supabase-preaching"));
  assert.match(failure, /\[redacted\]/);
  assert.doesNotMatch(failure, /synthetic-db-password/);
  assert.equal([...fake.state.files.values()].filter((f) => f.bytes && f.appProperties.verified === "1").length, 5, "4 Firestore files + manifest");
  assert.equal(fake.state.receipts.length, 0);
});

test("a failing optional source (supabase-lvzion) turns the night red but still sends the Preaching receipt", async () => {
  const LVZION_URL = "postgresql://postgres.lvzionref:synthetic-db-password@aws-0-us-west-1.pooler.supabase.com:5432/postgres";
  const { fake, options } = setup({ env: { RECEIPT: "on", SUPABASE_DB_URL_LVZION: LVZION_URL } });
  const healthy = options.readPostgresImpl;
  options.readPostgresImpl = async (url) => {
    if (url.includes("lvzionref")) throw new Error(`connect failed for ${url}`);
    return healthy(url);
  };
  const result = await runCloudBackup(options);
  assert.equal(result.ok, false);
  const failure = result.failures.find((f) => f.startsWith("supabase-lvzion"));
  assert.ok(failure, "the optional source's failure is recorded");
  assert.doesNotMatch(failure, /synthetic-db-password/);
  assert.equal(result.failures.filter((f) => f.startsWith("supabase-preaching")).length, 0);
  assert.equal(fake.state.receipts.length, 1, "the old app's receipt still goes out");
  assert.match(result.receiptStatus, /^delivered/);
});

test("missing secrets are named, never guessed: no federated token, no database URL", async () => {
  const { options } = setup({ env: { FIRESTORE_ACCESS_TOKEN: "", SUPABASE_DB_URL_PREACHING: "" } });
  const result = await runCloudBackup(options);
  assert.equal(result.ok, false);
  assert.match(result.failures.join(), /FIRESTORE_ACCESS_TOKEN is not set/);
  assert.match(result.failures.join(), /SUPABASE_DB_URL_PREACHING is not set/);
});

test("the optional LV Zion app database is skipped until its secret exists, then backed up the same way", async () => {
  const first = setup();
  const skipped = await runCloudBackup(first.options);
  assert.equal(skipped.ok, true);
  assert.ok(skipped.results.some((r) => r.name === "supabase-lvzion" && r.state === "skip"));

  const second = setup({ env: { SUPABASE_DB_URL_LVZION: DB_URL } });
  const both = await runCloudBackup(second.options);
  assert.equal(both.ok, true);
  const sources = new Set([...second.fake.state.files.values()].filter((f) => f.bytes).map((f) => f.appProperties.source));
  for (const s of ["supabase-lvzion", "supabase-lvzion-app", "supabase-lvzion-managed"]) assert.ok(sources.has(s), s);
});

test("a dry run reads and counts but writes, uploads and sends nothing", async () => {
  const { fake, options } = setup({ env: { RECEIPT: "on" } });
  options.argv = ["--dry-run"];
  const result = await runCloudBackup(options);
  assert.equal(result.ok, true, result.failures.join());
  assert.equal([...fake.state.files.values()].filter((f) => f.bytes).length, 0);
  assert.equal(fake.state.receipts.length, 0);
  assert.ok(result.results.some((r) => r.name === "supabase-preaching" && /pg_dump 17 \(dry run\)/.test(r.summary)));
});

test("a dry run without Drive secrets still counts every source", async () => {
  const { options } = setup({ env: { GDRIVE_CLIENT_ID: "", GDRIVE_FOLDER_ID: "" } });
  options.argv = ["--dry-run"];
  const result = await runCloudBackup(options);
  assert.equal(result.ok, true, result.failures.join());
});

test("on-demand runs are tagged adhoc so they never displace the daily, weekly or monthly copies", async () => {
  const { fake, options } = setup({ env: { GITHUB_EVENT_NAME: "workflow_dispatch" }, now: "2026-10-11T10:00:00.000Z" });
  await runCloudBackup(options);
  const tiers = new Set([...fake.state.files.values()].filter((f) => f.bytes).map((f) => f.appProperties.tier));
  assert.deepEqual([...tiers], ["adhoc"]);
});

test("bootstrap creates the app folder, proves one verified upload, trashes the test file and prints the id", async () => {
  const { fake, options, logs } = setup({ env: { GDRIVE_FOLDER_ID: "" } });
  fake.state.files.clear();
  options.argv = ["--bootstrap"];
  const result = await runCloudBackup(options);
  assert.equal(result.ok, true, result.failures.join());
  const folder = [...fake.state.files.values()].find((f) => f.mimeType === "application/vnd.google-apps.folder");
  assert.equal(folder.name, "church-data (cloud)");
  const check = [...fake.state.files.values()].find((f) => f.name === "bootstrap-check.txt");
  assert.equal(check.trashed, true);
  assert.ok(logs.some((l) => l.includes(`gh variable set GDRIVE_FOLDER_ID -R lovelaceaml-hub/church-data-backup --body ${folder.id}`)));
  assert.ok(!fake.state.calls.some((c) => c.includes("firestore")));

  // A second bootstrap finds the same folder instead of making another.
  await runCloudBackup(options);
  assert.equal([...fake.state.files.values()].filter((f) => f.mimeType === "application/vnd.google-apps.folder").length, 1);
});

test("without OPS_BEAT_URL the beat is a logged no-op and the run is unaffected", async () => {
  const { fake, options, logs } = setup({ env: { OPS_BEAT_URL: "" } });
  const result = await runCloudBackup(options);
  assert.equal(result.ok, true);
  assert.equal(fake.state.beats.length, 0);
  assert.ok(logs.some((l) => l.includes("ops beat skipped")));
});
