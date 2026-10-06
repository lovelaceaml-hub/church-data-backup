import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runCloudBackup } from "../scripts/cloud-backup.mjs";
import {
  assertLocalUrl,
  classifyRestoreErrors,
  compareCounts,
  countCopyRows,
  fetchRun,
  filterTocList,
  pickManifest,
  report,
} from "../scripts/rehearse-cloud.mjs";
import { assertLocalEmulator, compareSnapshots, normaliseFields, rehearseSnapshot } from "../scripts/rehearse-firestore.mjs";
import { createFakeGoogle } from "./fixtures/fake-google.mjs";

test("a rehearsal refuses any database that is not on this machine", () => {
  assert.equal(assertLocalUrl("postgresql://postgres:postgres@127.0.0.1:54322/postgres"), "postgresql://postgres:postgres@127.0.0.1:54322/postgres");
  assert.throws(() => assertLocalUrl("postgresql://postgres:x@aws-0-us-west-1.pooler.supabase.com:5432/postgres"), /never a live database/);
  assert.throws(() => assertLocalEmulator({}), /not set/);
  assert.throws(() => assertLocalEmulator({ FIRESTORE_EMULATOR_HOST: "firestore.googleapis.com:443" }), /local address/);
  assert.equal(assertLocalEmulator({ FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" }), "127.0.0.1:8080");
});

test("restore errors: known-benign ones are separated, real ones counted and redacted", () => {
  const stderr = [
    'pg_restore: error: could not execute query: ERROR:  schema "public" already exists',
    "pg_restore: error: could not execute query: ERROR:  relation \"x\" does not exist",
    "pg_restore: warning: errors ignored on restore: 2",
    "pg_restore: error: connection to postgresql://postgres:pw@127.0.0.1:54322/postgres failed",
  ].join("\n");
  const result = classifyRestoreErrors(stderr);
  assert.equal(result.benign, 1);
  assert.equal(result.real, 2);
  assert.ok(result.samples.every((s) => !s.includes(":pw@")));
});

test("cron jobs are counted from the dump text and never scheduled", () => {
  const text = 'SET x;\nCOPY "cron"."job" ("jobid", "schedule") FROM stdin;\n1\t* * * * *\n2\t0 3 * * *\n3\t5 4 * * *\n\\.\nCOPY "auth"."users" (id) FROM stdin;\n9\n\\.\n';
  assert.equal(countCopyRows(text, "cron", "job"), 3);
  assert.equal(countCopyRows(text, "auth", "users"), 1);
  assert.equal(countCopyRows("", "cron", "job"), 0);
  const list = '; Archive\n3480; 0 17541 TABLE DATA cron job supabase_admin\n3481; 0 17600 TABLE DATA auth users supabase_auth_admin\n';
  const filtered = filterTocList(list);
  assert.match(filtered, /^;3480; 0 17541 TABLE DATA cron job/m);
  assert.match(filtered, /^3481; 0 17600 TABLE DATA auth users/m);
});

test("count comparison names each difference in numbers only", () => {
  const app = { tables: 3, functions: 5, triggers: 2, policies: 1, indexes: 4, views: 1 };
  assert.deepEqual(compareCounts({ expected: { perTable: { "public.a": 2 }, app, cronJobs: 3, managedTriggers: 1 }, actual: { perTable: { "public.a": 2 }, app, cronJobs: 3, managedTriggers: 1 } }), []);
  const problems = compareCounts({
    expected: { perTable: { "public.a": 2, "public.b": 1 }, app, cronJobs: 3, managedTriggers: 1 },
    actual: { perTable: { "public.a": 1 }, app: { ...app, functions: 4 }, cronJobs: 0, managedTriggers: 0 },
  });
  assert.deepEqual(problems, [
    "rows public.a: expected 2, got 1",
    "rows public.b: expected 1, got missing",
    "functions: expected 5, got 4",
    "cron jobs: expected 3, got 0",
    "managed-table triggers: expected 1, got 0",
  ]);
});

test("the newest verified manifest is chosen", () => {
  const chosen = pickManifest([
    { id: "a", appProperties: { source: "manifest", verified: "1", ts: "2026-10-05T10:23:00Z" } },
    { id: "b", appProperties: { source: "manifest", verified: "1", ts: "2026-10-06T10:23:00Z" } },
    { id: "c", appProperties: { source: "manifest", ts: "2026-10-07T10:23:00Z" } },
    { id: "d", appProperties: { source: "lvz-rooms", verified: "1", ts: "2026-10-08T10:23:00Z" } },
  ]);
  assert.equal(chosen.id, "b");
  assert.equal(pickManifest([]), null);
});

test("fetch downloads the newest run and checks every sha256 against its manifest", async () => {
  const fake = createFakeGoogle({ firestore: { "lv-zion-duties": { duties: [{ id: "a", fields: { n: { integerValue: "1" } } }] } } });
  fake.state.files.set("f0000", { id: "f0000", mimeType: "application/vnd.google-apps.folder", parents: ["root"], appProperties: {}, trashed: false });
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rehearse-fetch-"));
  const env = { GDRIVE_CLIENT_ID: "i", GDRIVE_CLIENT_SECRET: "s", GDRIVE_REFRESH_TOKEN: "r", GDRIVE_FOLDER_ID: "f0000", FIRESTORE_ACCESS_TOKEN: "t", GITHUB_EVENT_NAME: "schedule" };
  const backup = await runCloudBackup({ env, argv: [], fetchImpl: fake.fetchImpl, log: () => {}, tmpRoot, driveOptions: { pollDelayMs: 0 }, sleep: async () => {} });
  assert.equal(backup.files.length, 4);
  const outDir = path.join(tmpRoot, "rehearsal");
  const result = await fetchRun({ outDir, env, fetchImpl: fake.fetchImpl, log: () => {} });
  assert.equal(result.ok, true);
  assert.equal(result.checked, 4);
  assert.ok(fs.existsSync(path.join(outDir, "manifest.json")));

  // A file altered on Drive after the run is caught.
  const stored = [...fake.state.files.values()].find((f) => f.name?.endsWith("-lv-zion-duties.json"));
  stored.bytes = Buffer.concat([stored.bytes, Buffer.from(" ")]);
  const second = await fetchRun({ outDir: path.join(tmpRoot, "rehearsal2"), env, fetchImpl: fake.fetchImpl, log: () => {} });
  assert.equal(second.ok, false);
  assert.equal(second.problems, 1);
});

test("the report is counts only, and any missing or failed step makes it red", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rehearse-report-"));
  const summary = path.join(dir, "summary.md");
  fs.writeFileSync(path.join(dir, "results-fetch.json"), JSON.stringify({ step: "fetch", ok: true, checked: 8, files: 8, runStartedAt: "2026-10-06T10:23:00Z", tier: "daily" }));
  fs.writeFileSync(path.join(dir, "results-postgres.json"), JSON.stringify({ step: "postgres", ok: true, results: [{ source: "supabase-preaching", tables: 10, rows: 99, functions: 1, triggers: 1, policies: 1, cronJobs: 3, problems: [] }] }));
  fs.writeFileSync(path.join(dir, "results-json.json"), JSON.stringify({ step: "json", ok: true, results: [{ source: "supabase-preaching", ok: true, tables: 10 }] }));
  const red = await report({ dir, status: "success", env: { GITHUB_STEP_SUMMARY: summary }, log: () => {} });
  assert.equal(red.ok, false, "firestore step missing");
  fs.writeFileSync(path.join(dir, "results-firestore.json"), JSON.stringify({ step: "firestore", ok: true, results: [{ source: "lvz-rooms", documentsActual: 5, documentsExpected: 5, fieldMismatches: 0 }] }));
  const green = await report({ dir, status: "success", env: { GITHUB_STEP_SUMMARY: summary }, log: () => {} });
  assert.equal(green.ok, true);
  assert.equal((await report({ dir, status: "failure", env: {}, log: () => {} })).ok, false);
  assert.match(fs.readFileSync(summary, "utf8"), /Restore rehearsal: green/);
});

// ------------------------------------------------------------- Firestore emulator

/** A tiny in-memory Firestore emulator speaking just the REST calls the rehearsal makes. */
function fakeEmulator({ dropField = false } = {}) {
  const docs = new Map(); // path -> fields
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    assert.equal(url.host, "127.0.0.1:8080", "only the emulator is ever called");
    const method = init.method ?? "GET";
    if (url.pathname.startsWith("/emulator/v1/") && method === "DELETE") {
      docs.clear();
      return new Response("{}");
    }
    const m = /\/v1\/projects\/([^/]+)\/databases\/\(default\)\/documents\/?(.*)$/.exec(url.pathname.replace(/:listCollectionIds$/, ""));
    const project = m[1];
    const rest = m[2];
    if (url.pathname.endsWith(":listCollectionIds")) {
      const depth = rest ? rest.split("/").length + 1 : 1;
      const ids = new Set();
      for (const p of docs.keys()) {
        const segs = p.split("/");
        if (segs.length - 1 >= depth && (!rest || p.startsWith(`${rest}/`))) ids.add(segs[depth - 1]);
      }
      return new Response(JSON.stringify({ collectionIds: [...ids] }));
    }
    if (method === "POST") {
      const id = url.searchParams.get("documentId");
      const body = JSON.parse(init.body);
      const fields = { ...body.fields };
      if (dropField) delete fields[Object.keys(fields)[0]];
      docs.set(`${rest}/${id}`, fields);
      return new Response("{}");
    }
    const depth = rest.split("/").length + 1;
    const list = [...docs.entries()]
      .filter(([p]) => p.startsWith(`${rest}/`) && p.split("/").length === depth)
      .map(([p, fields]) => ({ name: `projects/${project}/databases/(default)/documents/${p}`, fields, createTime: "2026-10-06T00:00:00.123Z" }));
    return new Response(JSON.stringify({ documents: list }));
  };
  return { fetchImpl, docs };
}

const SNAPSHOT = {
  kind: "firestore",
  project: "lvz-rooms",
  collections: {
    rooms: [
      { name: "projects/lvz-rooms/databases/(default)/documents/rooms/r1", fields: { n: { integerValue: "1" }, when: { timestampValue: "2026-10-01T00:00:00Z" }, tags: { arrayValue: { values: [{ stringValue: "a" }] } } } },
      { name: "projects/lvz-rooms/databases/(default)/documents/rooms/r2", fields: { d: { doubleValue: 1.5 }, m: { mapValue: { fields: { b: { booleanValue: true } } } } } },
    ],
    "rooms/r1/bookings": [{ name: "projects/lvz-rooms/databases/(default)/documents/rooms/r1/bookings/b1", fields: { ok: { booleanValue: true } } }],
  },
};

test("timestamps and numbers normalise so equal data compares equal", () => {
  assert.deepEqual(
    normaliseFields({ t: { timestampValue: "2026-10-01T00:00:00Z" }, d: { doubleValue: "1.5" } }),
    normaliseFields({ d: { doubleValue: 1.5 }, t: { timestampValue: "2026-10-01T00:00:00.000000Z" } }),
  );
});

test("a Firestore backup written into the emulator reads back with equal counts and fields", async (t) => {
  const prev = process.env.FIRESTORE_EMULATOR_HOST;
  process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
  t.after(() => { if (prev === undefined) delete process.env.FIRESTORE_EMULATOR_HOST; else process.env.FIRESTORE_EMULATOR_HOST = prev; });
  const emulator = fakeEmulator();
  // dumpFirestore reads with the global fetch; route it to the fake for this test.
  const realFetch = globalThis.fetch;
  globalThis.fetch = emulator.fetchImpl;
  t.after(() => { globalThis.fetch = realFetch; });
  const result = await rehearseSnapshot(SNAPSHOT, { project: "demo-church-rehearsal", env: { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" }, fetchImpl: emulator.fetchImpl });
  assert.equal(result.written, 3);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.documentsActual, 3);
  assert.ok([...emulator.docs.keys()].every((p) => !p.includes("lvz-rooms")), "written under the emulator project only");

  const lossy = fakeEmulator({ dropField: true });
  globalThis.fetch = lossy.fetchImpl;
  const bad = await rehearseSnapshot(SNAPSHOT, { project: "demo-church-rehearsal", env: { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" }, fetchImpl: lossy.fetchImpl });
  assert.equal(bad.ok, false);
  assert.ok(bad.fieldMismatches > 0);
});

test("compareSnapshots catches a missing document and an extra collection", () => {
  const actual = { collections: { rooms: [SNAPSHOT.collections.rooms[0]], extra: [{ name: "x/documents/extra/1", fields: {} }] } };
  const result = compareSnapshots({ collections: { rooms: SNAPSHOT.collections.rooms } }, actual);
  assert.equal(result.ok, false);
  assert.equal(result.missing, 1);
  assert.equal(result.extraCollections, 1);
});
