import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Must come before anything that loads scripts/lib.mjs; see test/_isolate.mjs.
import { TEST_ROOT } from "./_isolate.mjs";

import { resolveMacSourceMode } from "../scripts/sources.mjs";

const BACKUP = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "backup.mjs");

const readFrom = (files) => (file) => {
  if (!(file in files)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
  if (files[file] instanceof Error) throw files[file];
  return files[file];
};

test("the Mac church job backs up everything unless told plaud-only", () => {
  assert.deepEqual(resolveMacSourceMode({ env: {} }), { mode: "all", from: "default" });
  assert.deepEqual(resolveMacSourceMode({ env: {}, configPath: "/c.json", readFile: readFrom({}) }), { mode: "all", from: "default" });
  assert.deepEqual(resolveMacSourceMode({ env: {}, configPath: "/c.json", readFile: readFrom({ "/c.json": '{"sources":"plaud-only"}' }) }), { mode: "plaud-only", from: "config" });
  assert.deepEqual(resolveMacSourceMode({ env: { CHURCH_BACKUP_SOURCES: "all" }, configPath: "/c.json", readFile: readFrom({ "/c.json": '{"sources":"plaud-only"}' }) }), { mode: "all", from: "env" });
  assert.deepEqual(resolveMacSourceMode({ env: {}, configPath: "/c.json", readFile: readFrom({ "/c.json": "{}" }) }), { mode: "all", from: "config" });
});

test("a typo or broken config falls back to all sources and reports an error", () => {
  for (const result of [
    resolveMacSourceMode({ env: { CHURCH_BACKUP_SOURCES: "plaud" } }),
    resolveMacSourceMode({ env: {}, configPath: "/c.json", readFile: readFrom({ "/c.json": "{not json" }) }),
    resolveMacSourceMode({ env: {}, configPath: "/c.json", readFile: readFrom({ "/c.json": '{"sources":"none"}' }) }),
    resolveMacSourceMode({ env: {}, configPath: "/c.json", readFile: readFrom({ "/c.json": Object.assign(new Error("denied"), { code: "EACCES" }) }) }),
  ]) {
    assert.equal(result.mode, "all");
    assert.ok(result.error);
  }
});

function dryRun(extraEnv) {
  const home = fs.mkdtempSync(path.join(TEST_ROOT, "home-"));
  const env = { ...process.env, HOME: home, ...extraEnv };
  delete env.FIRESTORE_ACCESS_TOKEN;
  delete env.FIRESTORE_EMULATOR_HOST;
  // Never reach a live database or the Keychain from a test, even on the Mac:
  // a direct-host URL is refused before any connection, and USER points the
  // Keychain lookup at an account that does not exist.
  env.DB_URL_SUPABASE_PREACHING = "postgresql://test@db.invalid-test-host.supabase.co:5432/none";
  env.USER = "church-backup-test-no-such-user";
  Object.assign(env, extraEnv);
  return spawnSync(process.execPath, [BACKUP, "--dry-run"], { env, encoding: "utf8", timeout: 60_000 });
}

test("plaud-only: the dry run never touches Firestore or Supabase and still checks Personal Plaud", () => {
  const result = dryRun({ CHURCH_BACKUP_SOURCES: "plaud-only" });
  const out = result.stdout;
  assert.match(out, /Firestore and Supabase skipped \(plaud-only\)/);
  assert.match(out, /personal-plaud/);
  for (const name of ["lv-zion-duties", "lv-wm-prayer", "lvz-rooms", "lvz-tours-2026", "supabase-preaching"]) {
    assert.doesNotMatch(out, new RegExp(`^\\s+(ok|!!|\\.\\.)\\s+${name}\\b`, "m"), name);
  }
});

test("default (all): the dry run still lists every church source exactly as before", () => {
  const result = dryRun({ CHURCH_BACKUP_SOURCES: "" });
  const out = result.stdout;
  assert.doesNotMatch(out, /plaud-only/);
  for (const name of ["lv-zion-duties", "lv-wm-prayer", "lvz-rooms", "lvz-tours-2026", "supabase-preaching", "personal-plaud"]) {
    assert.match(out, new RegExp(`^\\s+(ok|!!|\\.\\.)\\s+${name}\\b`, "m"), name);
  }
});

test("an unknown mode is a red night that still backs up everything", () => {
  const result = dryRun({ CHURCH_BACKUP_SOURCES: "plaudonly" });
  assert.match(result.stdout, /config: unknown CHURCH_BACKUP_SOURCES value/);
  assert.match(result.stdout, /^\s+(ok|!!|\.\.)\s+lv-zion-duties\b/m);
  assert.notEqual(result.status, 0);
});
