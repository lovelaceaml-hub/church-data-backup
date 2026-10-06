import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts");
const MAC_ONLY = [/^lib\.mjs$/, /^drive-state\.mjs$/, /^offsite-child\.mjs$/, /^mac-.*\.mjs$/, /^sqlite\.mjs$/, /^backup\.mjs$/, /^verify\.mjs$/];

/** Every local module a script loads, following static and dynamic imports. */
function graph(entry, seen = new Set()) {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  const text = fs.readFileSync(path.join(SCRIPTS, entry), "utf8");
  for (const [, spec] of text.matchAll(/(?:from|import\()\s*["']\.\/([^"']+)["']/g)) graph(spec, seen);
  return seen;
}

for (const entry of ["cloud-backup.mjs", "rehearse-cloud.mjs", "rehearse-firestore.mjs", "oauth-consent.mjs", "ops-beat.mjs"]) {
  test(`${entry} never loads the Mac-only modules (HOME paths, lockf, osascript, Drive mount)`, () => {
    const loaded = [...graph(entry)];
    for (const name of loaded) {
      assert.ok(!MAC_ONLY.some((re) => re.test(name)), `${entry} loads ${name}`);
    }
  });
}

test("firestore.mjs loads firebase-tools only inside the Mac fallback, never at import time", () => {
  const text = fs.readFileSync(path.join(SCRIPTS, "firestore.mjs"), "utf8");
  const topLevel = text.split("export async function accessToken")[0];
  assert.doesNotMatch(topLevel, /require\("firebase-tools/);
});

test("restore.mjs is not part of the cloud backup graph", () => {
  assert.ok(!graph("cloud-backup.mjs").has("restore.mjs"));
});
