import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Must come before anything that loads scripts/lib.mjs; see test/_isolate.mjs.
import { TEST_ROOT } from "./_isolate.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RESTORE = path.join(HERE, "..", "scripts", "restore.mjs");
const MOCK_FETCH = path.join(HERE, "fixtures", "mock-fetch.mjs");

function runRestore(args, extraEnv) {
  const dir = fs.mkdtempSync(path.join(TEST_ROOT, "restore-token-"));
  const file = path.join(dir, "daily-2026-10-05-demo-project.json");
  const snapshot = {
    kind: "firestore",
    version: 1,
    project: "demo-project",
    counts: { collections: 1, documents: 2 },
    collections: {
      notes: [
        { name: "projects/demo-project/databases/(default)/documents/notes/a", fields: { n: { integerValue: "1" } } },
        { name: "projects/demo-project/databases/(default)/documents/notes/b", fields: { n: { integerValue: "2" } } },
      ],
    },
  };
  fs.writeFileSync(file, JSON.stringify(snapshot));
  const logFile = path.join(dir, "requests.jsonl");
  const env = { ...process.env, MOCK_FETCH_LOG: logFile, ...extraEnv };
  delete env.FIRESTORE_EMULATOR_HOST;
  Object.assign(env, extraEnv);
  const result = spawnSync(process.execPath, ["--import", MOCK_FETCH, RESTORE, file, ...args], { env, encoding: "utf8" });
  const requests = fs.existsSync(logFile)
    ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];
  return { result, requests };
}

test("a Firestore rehearsal sends the real access token, never a Promise", () => {
  const { result, requests } = runRestore(["--rehearse"], { FIRESTORE_ACCESS_TOKEN: "synthetic-token-not-a-secret" });
  assert.ok(requests.length >= 2, `expected writes, got ${requests.length}: ${result.stderr}`);
  for (const request of requests) {
    assert.equal(request.authorization, "Bearer synthetic-token-not-a-secret");
    assert.doesNotMatch(String(request.authorization), /\[object Promise\]/);
  }
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("--clean-rehearsal also awaits the token", () => {
  const { requests } = runRestore(["--clean-rehearsal"], { FIRESTORE_ACCESS_TOKEN: "synthetic-token-not-a-secret" });
  assert.ok(requests.length >= 1);
  for (const request of requests) assert.equal(request.authorization, "Bearer synthetic-token-not-a-secret");
});

test("with FIRESTORE_EMULATOR_HOST set, a rehearsal goes only to the local emulator", () => {
  const { result, requests } = runRestore(["--rehearse"], { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8085" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(requests.length >= 2);
  for (const request of requests) {
    assert.match(request.url, /^http:\/\/127\.0\.0\.1:8085\/v1\/projects\/demo-project\//);
    assert.equal(request.authorization, "Bearer owner");
  }
});
