import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Must come before any scripts/ import; see test/_isolate.mjs for why.
import { TEST_ROOT } from "./_isolate.mjs";

import {
  DESTINATIONS,
  MAC_BACKUP_DIR,
  MAC_HOME,
  MAC_OFFSITE_ROOT,
  SETS,
  WORK_SENSITIVITIES,
  assertDestinationAllowed,
  isEnabled,
} from "../scripts/mac-sets.mjs";
import { hasSecretContent, isSecretName, probeWorkMarkers, walkSet } from "../scripts/mac-walk.mjs";

const SCRIPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts");

test("every Mac path resolves inside the test root", () => {
  for (const value of [MAC_HOME, MAC_BACKUP_DIR, MAC_OFFSITE_ROOT, ...Object.values(DESTINATIONS).flatMap((d) => [d.localDir, d.offsiteDir, d.ledgerPath])]) {
    assert.ok(path.resolve(value).startsWith(path.resolve(TEST_ROOT)), `${value} is outside the test root`);
  }
});

test("set names are unique and every set declares a known kind, cadence, sensitivity and destination", () => {
  const names = SETS.map((set) => set.name);
  assert.equal(new Set(names).size, names.length);
  for (const set of SETS) {
    assert.ok(["tar", "sqlite", "git", "mirror"].includes(set.kind), set.name);
    assert.ok(["nightly", "weekly", "once"].includes(set.cadence), set.name);
    assert.ok(["personal", "church", "mixed", "phi-work"].includes(set.sensitivity), set.name);
    assert.ok(["personal", "work"].includes(set.destination), set.name);
    if (set.kind === "sqlite") assert.ok(set.sqlite?.db, set.name);
    if (set.kind === "git") assert.ok(set.git?.repos?.length, set.name);
  }
});

test("every phi-work and mixed set goes to work", () => {
  for (const set of SETS.filter((item) => WORK_SENSITIVITIES.has(item.sensitivity))) {
    assert.equal(set.destination, "work", set.name);
  }
});

test("sets the Lane 0 critique found misrouted now go to work", () => {
  const work = (name) => SETS.find((set) => set.name === name)?.destination;
  assert.equal(work("ai-usage-db"), "work");
  assert.equal(work("codex-app-db"), "work");
  assert.equal(work("usage-archives"), "work");
  const personalSources = SETS.filter((set) => set.destination === "personal").flatMap((set) => [
    ...set.sources.map((source) => (typeof source === "string" ? source : `gitDirty:${source.gitDirty}`)),
    ...(set.sqlite ? [set.sqlite.db] : []),
    ...(set.git ? set.git.repos : []),
  ]);
  for (const forbidden of [
    "Automation/file-organizer",
    "Automation/fleet-status.json",
    ".codex/config.toml",
    "Library/LaunchAgents",
    "Projects/ai-usage-dashboard/data/usage.db",
    "Projects/ai-usage-dashboard",
    "Projects",
    "gitDirty:Projects",
  ]) {
    assert.ok(!personalSources.includes(forbidden), `${forbidden} must not be in a personal set`);
  }
  for (const source of personalSources) {
    assert.ok(!/optimumedicine|revenue cycle/i.test(source), `${source} names work`);
  }
});

test("work resolves under Work/OptimuMedicine and personal under Automation/Backups", () => {
  assert.equal(path.relative(MAC_OFFSITE_ROOT, DESTINATIONS.work.offsiteDir), path.join("Work", "OptimuMedicine", "Backups", "mac-work-data"));
  assert.equal(path.relative(MAC_OFFSITE_ROOT, DESTINATIONS.personal.offsiteDir), path.join("Automation", "Backups", "mac-data"));
  for (const set of SETS) {
    assert.doesNotThrow(() => assertDestinationAllowed(set, DESTINATIONS[set.destination].offsiteDir));
  }
});

test("assertDestinationAllowed refuses crossed routes, including through a symlink", () => {
  const work = SETS.find((set) => set.name === "om-workspace");
  const personal = SETS.find((set) => set.name === "app-state");
  assert.throws(() => assertDestinationAllowed(work, DESTINATIONS.personal.offsiteDir), /DESTINATION_REFUSED|work set/);
  assert.throws(() => assertDestinationAllowed(personal, DESTINATIONS.work.offsiteDir), /personal set/);
  assert.throws(() => assertDestinationAllowed(work, path.join(TEST_ROOT, "elsewhere")), /outside the Drive root/);
  assert.throws(() => assertDestinationAllowed({ ...work, destination: "personal" }, DESTINATIONS.personal.offsiteDir), /must go to work/);

  // A personal folder that is really a symlink into Work/ is caught on the resolved path.
  const sneaky = path.join(MAC_OFFSITE_ROOT, "Automation", "Backups", "sneaky");
  fs.mkdirSync(path.join(MAC_OFFSITE_ROOT, "Work", "Other"), { recursive: true });
  fs.mkdirSync(path.dirname(sneaky), { recursive: true });
  fs.symlinkSync(path.join(MAC_OFFSITE_ROOT, "Work", "Other"), sneaky);
  assert.throws(() => assertDestinationAllowed(personal, sneaky), /personal set/);
});

test("no source sits in iCloud, Downloads or a cloud mount", () => {
  const forbidden = ["Desktop", "Documents", "Downloads", "Library/Mobile Documents", "Library/CloudStorage"];
  for (const set of SETS) {
    const sources = [
      ...set.sources.map((source) => (typeof source === "string" ? source : source.gitDirty)),
      ...(set.sqlite ? [set.sqlite.db] : []),
      ...(set.git ? set.git.repos : []),
    ];
    for (const source of sources) {
      for (const prefix of forbidden) {
        assert.ok(source !== prefix && !source.startsWith(`${prefix}/`), `${set.name}: ${source}`);
      }
    }
  }
});

test("answer-gated sets stay off, and the 'no' answers (Q3, Q5) built no set", () => {
  const gated = SETS.filter((set) => set.enabledBy);
  assert.deepEqual(gated.map((set) => set.enabledBy).sort(), ["Q2", "Q4", "Q6"]);
  for (const set of gated) {
    assert.equal(isEnabled(set, {}), false, set.name);
    assert.equal(isEnabled(set, { MAC_BACKUP_ENABLE: set.enabledBy }), true, set.name);
  }
  assert.ok(!SETS.some((set) => ["plaud-prescrub-db", "ai-os-notes", "plaud-audio", "plaud-transcripts-july"].includes(set.name)));
});

// Every secret file named in the plan's sweep (D9), recreated by relative name
// with harmless content inside the synthetic home.
const SWEEP_SECRETS = [
  "Projects/my-memo-automation/companion/data/token",
  "Projects/my-memo-automation/companion/data/.env",
  "Projects/my-memo-automation/companion/data/.env.local",
  "Projects/my-memo-automation/companion/data/server.pem",
  "Projects/my-memo-automation/companion/data/signing.key",
  "Projects/my-memo-automation/companion/data/cert.p12",
  "Projects/my-memo-automation/companion/data/id_ed25519",
  "Projects/docs-scout/data/state/google-token.json",
  "Projects/docs-scout/data/state/auth.json",
  "Projects/docs-scout/data/state/oauth_creds.json",
  "Projects/docs-scout/data/state/credentials.json",
  "Projects/docs-scout/data/state/client_secret.json",
  "Projects/docs-scout/data/ledger/push-keys.json",
  "Projects/docs-scout/data/ledger/notify.json",
  "Projects/docs-scout/data/ledger/app.runtime.env",
  "Projects/docs-scout/data/ledger/deployment-secrets.json",
  "Projects/docs-scout/data/ledger/database-connection.json",
  "Projects/docs-scout/data/ledger/vercel-env-payload.json",
  "Projects/docs-scout/data/ledger/initial-setup-codes.csv",
  "Projects/docs-scout/data/ledger/config.json.bak-20260901",
  "Projects/docs-scout/data/ledger/link-qr.png",
  "Projects/docs-scout/data/ledger/.netrc",
  "Projects/docs-scout/data/ledger/.npmrc",
  "Projects/docs-scout/data/ledger/.ssh/known",
  "Projects/docs-scout/data/ledger/.plaud/session",
  "Projects/docs-scout/data/ledger/.supabase/access",
  "Projects/docs-scout/data/ledger/.mcp-auth/cache",
  "Projects/docs-scout/data/ledger/.image-studio/keys",
];

function writeFile(home, rel, content = "harmless\n") {
  fs.mkdirSync(path.join(home, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(home, rel), content);
}

test("every secret file from the sweep is held back, and key-shaped content is caught", () => {
  const home = fs.mkdtempSync(path.join(TEST_ROOT, "secrets-home-"));
  for (const rel of SWEEP_SECRETS) writeFile(home, rel);
  writeFile(home, "Projects/my-memo-automation/companion/data/state.json", "{}\n");
  writeFile(home, "Projects/my-memo-automation/companion/data/.env.example", "NAME=value\n");
  // Key shapes are assembled at runtime so this repository holds no key-looking text.
  const fakeKey = ["sk", "ant", "api03", "x".repeat(30)].join("-");
  writeFile(home, "Projects/docs-scout/data/state/notes.txt", `copied by mistake: ${fakeKey}\n`);
  const header = ["-----BEGIN", "OPENSSH", "PRIVATE", "KEY-----"].join(" ");
  writeFile(home, "Projects/docs-scout/data/state/looks-plain.txt", `${header}\nabc\n`);

  const appState = SETS.find((set) => set.name === "app-state");
  const walk = walkSet(appState, { home });
  const kept = new Set(walk.files.map((file) => file.rel));
  for (const rel of SWEEP_SECRETS) {
    assert.ok(!kept.has(rel), `${rel} must not be captured`);
    const heldItself = walk.heldBack.includes(rel);
    const heldParent = walk.heldBack.some((held) => rel.startsWith(`${held}/`));
    assert.ok(heldItself || heldParent, `${rel} is counted as held back`);
  }
  assert.ok(walk.heldBack.includes("Projects/docs-scout/data/state/notes.txt"));
  assert.ok(walk.heldBack.includes("Projects/docs-scout/data/state/looks-plain.txt"));
  assert.ok(kept.has("Projects/my-memo-automation/companion/data/state.json"));
  assert.ok(kept.has("Projects/my-memo-automation/companion/data/.env.example"), "example files are not secrets");

  assert.equal(isSecretName("summary-state.json"), false);
  assert.equal(hasSecretContent(Buffer.from("ordinary text")), false);
});

test("a per-set allowlist releases a false positive", () => {
  const home = fs.mkdtempSync(path.join(TEST_ROOT, "allow-home-"));
  writeFile(home, "Projects/logs/secretary-notes.md");
  const set = { ...SETS.find((item) => item.name === "app-state"), sources: ["Projects/logs"] };
  assert.ok(walkSet(set, { home }).heldBack.includes("Projects/logs/secretary-notes.md"));
  const allowed = walkSet({ ...set, allowSecrets: ["Projects/logs/secretary-notes.md"] }, { home });
  assert.ok(allowed.files.some((file) => file.rel === "Projects/logs/secretary-notes.md"));
});

test("the work-marker probe counts hits in personal text files and SQLite rows, by content not folder name", async () => {
  const home = fs.mkdtempSync(path.join(TEST_ROOT, "markers-home-"));
  writeFile(home, "Projects/logs/a.txt", "ordinary church notes\n");
  writeFile(home, "Projects/logs/b.txt", "follow up with OptimuMedicine billing\n");
  fs.mkdirSync(path.join(home, "Projects/logs/db"), { recursive: true });
  const db = path.join(home, "Projects/logs/db/app.db");
  execFileSync("/usr/bin/sqlite3", [db, "CREATE TABLE t(note TEXT); INSERT INTO t VALUES ('hello'), ('see revenue cycle sheet');"]);
  const set = { ...SETS.find((item) => item.name === "app-state"), sources: ["Projects/logs"] };
  const walk = walkSet(set, { home });
  const counts = await probeWorkMarkers(set, walk, { home });
  assert.deepEqual({ text: counts.textHits, sqlite: counts.sqliteHits }, { text: 1, sqlite: 1 });

  const clean = path.join(home, "clean.db");
  execFileSync("/usr/bin/sqlite3", [clean, "CREATE TABLE t(note TEXT); INSERT INTO t VALUES ('hello');"]);
  const sqliteSet = { ...SETS.find((item) => item.name === "personal-flow-db"), sqlite: { db: "clean.db" } };
  assert.equal((await probeWorkMarkers(sqliteSet, walkSet(sqliteSet, { home }), { home })).total, 0);
});

test("the dry run writes nothing, never touches the Keychain, prints no work paths, and exits 1 on missing sources", () => {
  const home = MAC_HOME;
  writeFile(home, "Projects/NEW OPTIMUMEDICINE/Clients/Patient Example/notes.txt", "synthetic\n");
  writeFile(home, "Projects/deliverables/exhibition-panels/panel-1.txt", "panel\n");
  const result = spawnSync(process.execPath, [path.join(SCRIPTS, "mac-backup.mjs"), "--dry-run", "--paths"], {
    env: { ...process.env, PATH: "/usr/bin:/bin", BACKUP_PASSPHRASE: "" },
    encoding: "utf8",
  });
  assert.equal(result.status, 1, "most synthetic sources are missing");
  assert.match(result.stdout, /personal exhibition-panels/);
  assert.match(result.stdout, /panel-1\.txt/, "personal paths are listed with --paths");
  assert.doesNotMatch(result.stdout, /Patient Example|notes\.txt/, "work paths are never printed");
  assert.match(result.stdout, /om-workspace .* 1 files/);
  assert.equal(fs.existsSync(MAC_BACKUP_DIR), false, "nothing was written");
  assert.equal(fs.existsSync(DESTINATIONS.work.offsiteDir), false);
});

test("a destination that cannot be resolved (a symlink loop) is refused, not checked by its written path", () => {
  const loopDir = path.join(MAC_OFFSITE_ROOT, "Automation", "Backups", "loop");
  fs.mkdirSync(path.dirname(loopDir), { recursive: true });
  fs.symlinkSync(loopDir, loopDir);
  const personal = SETS.find((set) => set.name === "app-state");
  assert.throws(() => assertDestinationAllowed(personal, path.join(loopDir, "inner")), /cannot resolve the destination/);
});
