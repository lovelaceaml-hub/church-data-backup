#!/usr/bin/env node
/**
 * Everything the Mac data job does on Google Drive, for one destination, in a
 * child process the parent can kill (Lane 0 finding 7): copy and verify the
 * staged snapshots, copy media for mirror sets, the File Provider upload
 * check, local cleanup, Drive cache eviction, pruning, and re-reading
 * Drive-only copies.
 *
 *   node scripts/mac-offsite.mjs --dest personal|work [--budget-bytes N] [--deep-verify]
 *
 * The parent runs this under the shared backup lock (`lockf`) and one
 * deadline. It prints one `@@CHILD_RESULT <json>` line of counts; never a path.
 */
import fs from "node:fs";
import path from "node:path";

import {

  isLedgerRowValid,
  loadLedger,
  pruneOffsite,
  reportChildResult,
  reverifyOffsiteOnly,
  saveLedgerAtomic,
  syncOffsite,
} from "./lib.mjs";
import { driveUploadState, evictFromDrive } from "./drive-state.mjs";
import { DESTINATIONS, MAC_BACKUP_DIR, MAC_HOME, SETS, TEST_MODE, assertDestinationAllowed, isEnabled } from "./mac-sets.mjs";
import { manifestNameFor, parseSnapshotName, snapshotGroupKey } from "./mac-snapshot.mjs";
import { copyMirrorFile, mirrorSetOf, planMirror } from "./mac-mirror.mjs";
import { probeWorkMarkers, walkSet } from "./mac-walk.mjs";
import { UPLOAD_GRACE_MS, ownsDataName, pruneGroups } from "./mac-policy.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;
const args = process.argv.slice(2);
const valueOf = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const destName = valueOf("--dest");
const DEEP = args.includes("--deep-verify");
const budgetBytes = Number(valueOf("--budget-bytes") ?? 4096 * 1024 * 1024);
let oversizedAllowed = args.includes("--oversized-allowed");
const env = process.env;
// Test hooks are honoured only in a synthetic test home (Section 5 review).
const testHook = (name) => (TEST_MODE ? env[name] : undefined);
const now = testHook("MAC_BACKUP_TEST_NOW") ? Date.parse(testHook("MAC_BACKUP_TEST_NOW")) : Date.now();

const report = {
  name: destName,
  syncOk: false,
  verified: 0,
  copied: 0,
  pending: 0,
  awaitingUpload: 0,
  notUploadedOverdue: 0,
  localDeleted: 0,
  evicted: 0,
  pruned: 0,
  pruneHeld: 0,
  pruneSkipped: null,
  mirror: [],
  mirrorBytes: 0,
  seedingBytes: 0,
  reread: 0,
  mismatches: 0,
  notEvicted: 0,
  oldestReadDays: 0,
  errors: 0,
  errorCodes: [],
};

const dest = DESTINATIONS[destName];
const sets = SETS.filter((set) => set.destination === destName);
const mirrorNames = sets.filter((set) => set.kind === "mirror").map((set) => set.name);
const ownedSnapshot = (name) => {
  const parsed = parseSnapshotName(name);
  return Boolean(parsed) && sets.some((set) => set.name === parsed.set);
};
const owns = (name) => ownedSnapshot(name) || Boolean(mirrorSetOf(name, mirrorNames));

// ------------------------------------------------- File Provider, or the test stand-in

const testUploads = testHook("MAC_BACKUP_TEST_UPLOAD_STATE");
function uploadStates(paths) {
  if (testUploads) {
    let spec = {};
    try {
      spec = JSON.parse(fs.readFileSync(testUploads, "utf8"));
    } catch {
      spec = {};
    }
    const notUploaded = new Set(spec.notUploaded ?? []);
    const none = notUploaded.has("*");
    return new Map(paths.map((file) => [file, { uploaded: !none && !notUploaded.has(path.basename(file)), downloaded: true }]));
  }
  return driveUploadState(paths);
}
function evictMany(paths) {
  if (testUploads) return new Map(paths.map((file) => [file, true]));
  return evictFromDrive(paths);
}

async function step(label, fn) {
  try {
    await fn();
  } catch (error) {
    report.errors += 1;
    report.errorCodes.push(`${label}:${error?.code ?? error?.name ?? "Error"}`);
  }
}

function finish() {
  reportChildResult(report);
  process.exit(0);
}

if (testHook("MAC_BACKUP_TEST_HANG_OFFSITE") === "1") {
  // Test hook: a Drive read stuck forever. Only a kill from outside ends it.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

if (!dest) {
  report.errors += 1;
  report.errorCodes.push("args:UNKNOWN_DESTINATION");
  finish();
}

// 0. Plan D2, checked again immediately before anything is written to Drive,
// and every staged file must belong to a set of THIS destination.
await step("route", async () => {
  for (const set of sets) assertDestinationAllowed(set, dest.offsiteDir, dest.offsiteRoot);
  fs.mkdirSync(dest.localDir, { recursive: true, mode: 0o700 });
  const strays = fs.readdirSync(dest.localDir).filter((name) => parseSnapshotName(name) && !ownedSnapshot(name));
  if (strays.length) throw Object.assign(new Error("a staged file belongs to another destination"), { code: "MISROUTED" });
});
if (report.errors) finish();

// 1. Copy every staged snapshot to Drive and verify it by a genuine read.
const offsite = await syncOffsite({
  sourceDir: dest.localDir,
  offsiteRoot: dest.offsiteRoot,
  offsiteDir: dest.offsiteDir,
  ledgerPath: dest.ledgerPath,
  sourceCheck: true,
  isBackupFile: ownedSnapshot,
  deepVerify: DEEP,
  verifySlice: Number(env.MAC_BACKUP_VERIFY_SLICE ?? 12),
  now,
  attempts: Number(env.MAC_BACKUP_OFFSITE_ATTEMPTS ?? 3),
  delayMs: Number(env.MAC_BACKUP_OFFSITE_RETRY_MS ?? 20_000),
});
report.syncOk = offsite.ok === true;
report.verified = (offsite.verifiedByRead ?? 0) + (offsite.verifiedByLedger ?? 0);
report.copied = offsite.copied ?? 0;
report.pending = offsite.pending ?? 0;
if (!offsite.ok) {
  report.syncError = String(offsite.error ?? "").split(":")[0];
  finish();
}

// 2. Mirror sets: media copied as ordinary files, each read back and hashed.
let budgetLeft = budgetBytes;
for (const set of sets.filter((item) => item.kind === "mirror" && isEnabled(item))) {
  const result = { name: set.name, state: "ok", copied: 0, adopted: 0, deferred: 0, settling: 0, upToDate: 0 };
  report.mirror.push(result);
  await step(`mirror-${set.name}`, async () => {
    try {
      const walk = walkSet(set, { home: MAC_HOME });
      if (walk.unreadable.length) throw Object.assign(new Error("unreadable"), { code: "UNREADABLE" });
      if (walk.missing.length) throw Object.assign(new Error("a source is missing"), { code: "SOURCE_MISSING" });
      if (set.destination === "personal") {
        const markers = await probeWorkMarkers(set, walk, { home: MAC_HOME });
        if (markers.total > 0) throw Object.assign(new Error("work material in a personal set"), { code: "WORK_MARKER" });
      }
      const ledger = loadLedger(dest.ledgerPath).ledger;
      const plan = planMirror(set, walk, ledger, {
        budgetBytes: Math.max(0, budgetLeft),
        now,
        existsOnDrive: (key) => fs.existsSync(path.join(dest.offsiteDir, key)),
        oversizedAllowed,
      });
      result.upToDate = plan.upToDate;
      result.settling = plan.settling;
      result.deferred = plan.deferred;
      report.seedingBytes += plan.deferredBytes;
      for (const file of plan.todo) {
        const outcome = await copyMirrorFile(MAC_HOME, file, { offsiteDir: dest.offsiteDir, ledgerPath: dest.ledgerPath, now });
        if (outcome.copied) {
          result.copied += 1;
          budgetLeft -= outcome.bytes;
          report.mirrorBytes += outcome.bytes;
          oversizedAllowed = false;
        } else if (outcome.adopted) {
          result.adopted += 1;
        }
      }
    } catch (error) {
      result.state = "fail";
      result.code = error.code ?? error.name ?? "Error";
      throw error;
    }
  });
}

// 3. Upload state from File Provider (Lane 0 finding 1). A file still not
// uploaded 48 hours after it was first copied turns the heartbeat red.
let states = new Map();
const drivePath = (name) => path.join(dest.offsiteDir, name);
const trackPath = path.join(dest.localDir, ".upload-state.json");
await step("upload", async () => {
  const ledger = loadLedger(dest.ledgerPath).ledger;
  const names = Object.keys(ledger).filter(owns);
  states = uploadStates(names.map(drivePath));
  let track = {};
  try {
    track = JSON.parse(fs.readFileSync(trackPath, "utf8"));
  } catch {
    track = {};
  }
  const next = {};
  for (const name of names) {
    const prior = track[name] ?? {};
    const firstSeen = prior.firstSeen ?? new Date(now).toISOString();
    const uploaded = states.get(drivePath(name))?.uploaded === true;
    next[name] = { firstSeen, uploadedAt: uploaded ? (prior.uploadedAt ?? new Date(now).toISOString()) : null };
    if (!uploaded) {
      report.awaitingUpload += 1;
      if (now - Date.parse(firstSeen) > UPLOAD_GRACE_MS) report.notUploadedOverdue += 1;
    }
  }
  const tmp = `${trackPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
  fs.renameSync(tmp, trackPath);
});
const isUploaded = (name) => states.get(drivePath(name))?.uploaded === true;

// 4. Local cleanup (plan D6): a staged copy goes only when its Drive copy has
// a valid row from a genuine read, the row still matches both files, and File
// Provider says it is uploaded. The newest snapshot of each nightly set stays.
await step("cleanup", async () => {
  const ledger = loadLedger(dest.ledgerPath).ledger;
  const nightly = new Set(sets.filter((set) => set.cadence === "nightly").map((set) => set.name));
  const local = fs.readdirSync(dest.localDir).filter(ownedSnapshot);
  const newest = new Map();
  for (const name of local) {
    const parsed = parseSnapshotName(name);
    if (!parsed?.data || parsed.partition || !nightly.has(parsed.set)) continue;
    if (!newest.has(parsed.set) || newest.get(parsed.set) < name) newest.set(parsed.set, name);
  }
  const keep = new Set();
  for (const name of newest.values()) {
    keep.add(name);
    keep.add(manifestNameFor(name));
  }
  for (const name of local) {
    if (keep.has(name)) continue;
    const row = ledger[name];
    if (!row || !isUploaded(name)) continue;
    const localFile = path.join(dest.localDir, name);
    const localStat = fs.statSync(localFile);
    let driveStat;
    try {
      driveStat = fs.statSync(drivePath(name));
    } catch {
      continue;
    }
    if (!isLedgerRowValid({ row, targetStat: driveStat, sourceStat: localStat, now })) continue;
    if (row.sourceStamp !== `${localStat.size}:${localStat.mtimeMs}:${localStat.ctimeMs}:${localStat.ino}`) continue;
    fs.rmSync(localFile);
    report.localDeleted += 1;
  }
});

// 5. Free the Drive app's cache (Lane 0 finding 9): evict proven, uploaded
// copies that have no staged twin.
await step("evict", async () => {
  const ledger = loadLedger(dest.ledgerPath).ledger;
  const candidates = Object.keys(ledger)
    .filter((name) => owns(name) && isUploaded(name) && states.get(drivePath(name))?.downloaded)
    .filter((name) => !fs.existsSync(path.join(dest.localDir, name)))
    .map(drivePath);
  for (const ok of evictMany(candidates).values()) if (ok) report.evicted += 1;
});

// 6. Prune Drive snapshots (plan D5 and D6). Never when the run state is
// unreadable (its seeds, anchors and shrink holds protect copies), and never
// while the clock reads earlier than a previous run (names sort by time).
let state = null;
try {
  state = JSON.parse(fs.readFileSync(path.join(MAC_BACKUP_DIR, "state.json"), "utf8"));
  if (!state || typeof state !== "object" || typeof state.sets !== "object") state = null;
} catch {
  state = null;
}
const maxRunAt = Date.parse(state?.nights?.maxRunAt ?? "");
if (!state) report.pruneSkipped = "STATE_UNREADABLE";
else if (state.pruneBlocked) report.pruneSkipped = state.pruneBlocked;
else if (Number.isFinite(maxRunAt) && now < maxRunAt) report.pruneSkipped = "CLOCK_BACKWARD";
if (report.pruneSkipped && report.pruneSkipped !== "CLOCK_BACKWARD") {
  report.errors += 1;
  report.errorCodes.push(`prune:${report.pruneSkipped}`);
}
if (!report.pruneSkipped) {
  await step("prune", async () => {
    const driveNames = fs.readdirSync(dest.offsiteDir);
    const { groups, held } = pruneGroups(driveNames, sets, state, now);
    report.pruneHeld = held.length;
    const result = pruneOffsite({
      offsiteDir: dest.offsiteDir,
      ledgerPath: dest.ledgerPath,
      ownsName: (name) => ownsDataName(name) && ownedSnapshot(name),
      groupKey: snapshotGroupKey,
      groups,
      isUploaded,
      // Every newer copy's manifest must be proven too: never delete the last
      // complete data-and-manifest pair (Section 5 review).
      companionsOf: (name) => [manifestNameFor(name)],
    });
    for (const name of result.deleted) {
      const manifest = manifestNameFor(name);
      fs.rmSync(drivePath(manifest), { force: true });
      saveLedgerAtomic(dest.ledgerPath, { [manifest]: null });
      // Staged copies of a pruned snapshot go too, or the next sync would copy
      // them back as "missing" (the loop Lane 0 finding 1 warned about).
      fs.rmSync(path.join(dest.localDir, name), { force: true });
      fs.rmSync(path.join(dest.localDir, manifest), { force: true });
    }
    report.pruned = result.deleted.length;
  });
}

// 7. Re-read Drive-only copies from the cloud (plan D7): snapshots after 30
// days, mirror files after 90; or everything with --deep-verify.
await step("reread", async () => {
  const deepMaxBytes = Number(env.MAC_BACKUP_DEEP_MAX_GB ?? 100) * 1024 ** 3;
  const evict = (file) => evictMany([file]).get(file) === true;
  const result = reverifyOffsiteOnly({
    offsiteDir: dest.offsiteDir,
    ledgerPath: dest.ledgerPath,
    localDir: dest.localDir,
    ownsName: owns,
    maxFiles: DEEP ? Infinity : Number(env.MAC_BACKUP_VERIFY_SLICE ?? 12),
    maxBytes: DEEP ? deepMaxBytes : Number(env.MAC_BACKUP_REVERIFY_MAX_BYTES ?? 2 * 1024 ** 3),
    minAgeMs: DEEP ? 0 : (name) => (mirrorSetOf(name, mirrorNames) ? 90 * DAY_MS : 30 * DAY_MS),
    now,
    evict,
  });
  report.reread = result.read;
  report.mismatches = result.mismatches.length;
  report.notEvicted = result.notEvicted;
  report.oldestReadDays = result.oldestDays;
  for (const failure of result.failures) report.errorCodes.push(`reread:${failure.code}`);
  report.errors += result.failures.length;
  // A copy the ledger knows about but Drive no longer has is a failure.
  if (result.missing.length) report.errorCodes.push(`reread:MISSING_ON_DRIVE`);
  report.errors += result.missing.length;
});

finish();
