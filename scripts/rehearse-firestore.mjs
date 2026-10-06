#!/usr/bin/env node
/**
 * Firestore restore rehearsal against the local emulator (spec P2-B C-2).
 *
 *   firebase emulators:exec --only firestore --project demo-church-rehearsal \
 *     "node scripts/rehearse-firestore.mjs --dir <folder with manifest.json>"
 *
 *   node scripts/rehearse-firestore.mjs <backup.json> [...]   (single files)
 *
 * For each Firestore backup it clears the emulator, writes every document
 * through the REST API, reads everything back with the same walker the backup
 * uses, and compares document counts per collection and every field value.
 *
 * It refuses to run unless FIRESTORE_EMULATOR_HOST points at this machine, so
 * a rehearsal can never write into a live project. That is also why the cloud
 * identity can stay read-only.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EMULATOR_TOKEN, dumpFirestore, emulatorHost, firestoreBase } from "./firestore.mjs";

export function assertLocalEmulator(env = process.env) {
  const host = emulatorHost(env);
  if (!host) throw new Error("FIRESTORE_EMULATOR_HOST is not set; this rehearsal only ever writes to the local emulator");
  const hostname = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  if (!["127.0.0.1", "localhost", "::1", "0.0.0.0"].includes(hostname)) {
    throw new Error("FIRESTORE_EMULATOR_HOST must be a local address");
  }
  return host;
}

/** Normalise one typed Firestore value so equal data compares equal. */
export function normaliseValue(value) {
  if (!value || typeof value !== "object") return value;
  if ("mapValue" in value) {
    const fields = value.mapValue?.fields ?? {};
    return { mapValue: normaliseFields(fields) };
  }
  if ("arrayValue" in value) return { arrayValue: (value.arrayValue?.values ?? []).map(normaliseValue) };
  if ("timestampValue" in value) {
    // The emulator may print a different number of fractional digits.
    const iso = String(value.timestampValue);
    const match = /\.(\d+)Z$/.exec(iso);
    const micros = match ? match[1].padEnd(6, "0").slice(0, 6) : "000000";
    return { timestampValue: `${iso.replace(/\.\d+Z$/, "").replace(/Z$/, "")}.${micros}Z` };
  }
  if ("doubleValue" in value) return { doubleValue: Number(value.doubleValue) };
  if ("integerValue" in value) return { integerValue: String(value.integerValue) };
  return value;
}

export function normaliseFields(fields = {}) {
  return Object.fromEntries(Object.keys(fields).sort().map((key) => [key, normaliseValue(fields[key])]));
}

const docId = (name) => name.split("/documents/")[1];

/** Compare a backup snapshot with what the emulator returned. Counts only in the result. */
export function compareSnapshots(expected, actual) {
  const collections = [];
  let fieldMismatches = 0;
  let missing = 0;
  for (const [collection, docs] of Object.entries(expected.collections)) {
    const got = new Map((actual.collections[collection] ?? []).map((d) => [docId(d.name), d]));
    let mismatched = 0;
    let absent = 0;
    for (const doc of docs) {
      const other = got.get(docId(doc.name));
      if (!other) {
        absent += 1;
        continue;
      }
      if (JSON.stringify(normaliseFields(doc.fields)) !== JSON.stringify(normaliseFields(other.fields))) mismatched += 1;
    }
    fieldMismatches += mismatched;
    missing += absent;
    collections.push({ expected: docs.length, actual: got.size, mismatched, missing: absent });
  }
  const extraCollections = Object.keys(actual.collections).filter((name) => !(name in expected.collections) && actual.collections[name].length).length;
  const ok = missing === 0 && fieldMismatches === 0 && extraCollections === 0 && collections.every((c) => c.expected === c.actual);
  return {
    ok,
    collections: collections.length,
    documentsExpected: collections.reduce((a, c) => a + c.expected, 0),
    documentsActual: collections.reduce((a, c) => a + c.actual, 0),
    fieldMismatches,
    missing,
    extraCollections,
  };
}

async function emulatorCall(url, init = {}, fetchImpl = fetch) {
  const res = await fetchImpl(url, {
    ...init,
    headers: { Authorization: `Bearer ${EMULATOR_TOKEN}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`emulator ${init.method ?? "GET"} ${res.status}`);
  return res.status === 204 ? {} : res.json().catch(() => ({}));
}

/**
 * Rehearse one Firestore backup into the emulator under `project`.
 * Documents are written under the emulator's project, so the backup's real
 * project id is never used for a write.
 */
export async function rehearseSnapshot(snapshot, { project, env = process.env, fetchImpl = fetch } = {}) {
  const host = assertLocalEmulator(env);
  await emulatorCall(`http://${host}/emulator/v1/projects/${project}/databases/(default)/documents`, { method: "DELETE" }, fetchImpl);
  const base = `${firestoreBase(env)}/projects/${project}/databases/(default)/documents`;
  let written = 0;
  // Parents first, so a subcollection path always has its parent written.
  const entries = Object.entries(snapshot.collections).sort(([a], [b]) => a.split("/").length - b.split("/").length);
  for (const [collection, docs] of entries) {
    for (const doc of docs) {
      const id = doc.name.split("/").pop();
      const url = new URL(`${base}/${collection}`);
      url.searchParams.set("documentId", id);
      await emulatorCall(url, { method: "POST", body: JSON.stringify({ fields: doc.fields ?? {} }) }, fetchImpl);
      written += 1;
    }
  }
  const readBack = await dumpFirestore(project, EMULATOR_TOKEN, { fetchImpl });
  const remapped = {
    collections: Object.fromEntries(
      Object.entries(snapshot.collections).map(([collection, docs]) => [
        collection,
        docs.map((d) => ({ ...d, name: `projects/${project}/databases/(default)/documents/${docId(d.name)}` })),
      ]),
    ),
  };
  return { written, ...compareSnapshots(remapped, readBack) };
}

function firestoreFilesFromDir(dir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  return manifest.files.filter((f) => f.kind === "firestore-json").map((f) => ({ source: f.source, file: path.join(dir, f.name) }));
}

async function main() {
  const args = process.argv.slice(2);
  const dirIndex = args.indexOf("--dir");
  const dir = dirIndex >= 0 ? args[dirIndex + 1] : null;
  const inputs = dir
    ? firestoreFilesFromDir(dir)
    : args.filter((a) => !a.startsWith("--")).map((file) => ({ source: path.basename(file), file }));
  if (!inputs.length) {
    console.error("Usage: node scripts/rehearse-firestore.mjs --dir <rehearsal folder> | <backup.json> ...");
    process.exit(2);
  }
  assertLocalEmulator();
  const project = process.env.GCLOUD_PROJECT || "demo-church-rehearsal";
  const results = [];
  for (const { source, file } of inputs) {
    const snapshot = JSON.parse(fs.readFileSync(file, "utf8"));
    if (snapshot.kind !== "firestore") throw new Error(`${source} is not a Firestore backup`);
    const result = await rehearseSnapshot(snapshot, { project });
    results.push({ source, ...result });
    console.log(
      `  ${result.ok ? "ok " : "!! "} ${source.padEnd(18)} ${result.documentsActual}/${result.documentsExpected} documents in ` +
        `${result.collections} collections, ${result.fieldMismatches} field mismatches, ${result.missing} missing`,
    );
  }
  const ok = results.every((r) => r.ok);
  if (dir) fs.writeFileSync(path.join(dir, "results-firestore.json"), JSON.stringify({ step: "firestore", ok, results }, null, 2));
  console.log(`\n${ok ? "MATCH" : "MISMATCH"}: ${results.length} Firestore backup(s) rehearsed in the emulator`);
  process.exit(ok ? 0 : 1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((error) => {
    console.error(`FAILED: ${error?.message ?? error}`);
    process.exit(1);
  });
}
