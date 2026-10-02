#!/usr/bin/env node
/**
 * Nightly backup of the data on this Mac that exists nowhere else.
 * A separate job from scripts/backup.mjs (plan D1), sharing its
 * lock file and offsite verification code.
 *
 *   node scripts/mac-backup.mjs --dry-run           # what each set would take; writes nothing
 *   node scripts/mac-backup.mjs --dry-run --paths   # also list files, personal sets only
 *   node scripts/mac-backup.mjs --dry-run --only app-state,small-files
 *
 *   node scripts/mac-backup.mjs                     # the nightly run (LaunchAgent, 04:30)
 *   node scripts/mac-backup.mjs --only app-state    # just some sets
 *   node scripts/mac-backup.mjs --deep-verify       # also re-read every Drive copy
 *
 * The dry run never touches the Keychain, never writes a file, and never
 * prints a path of a work set (counts and sizes only, plan D4).
 *
 * The real run (plan Section 5, with Lane 0 findings 1, 6, 7, 9, 10, 19):
 *   1. one Mac run at a time (its own run lock), free space as macOS counts
 *      it for important work;
 *   2. snapshots into the local staging folders, nightly sets first, then due
 *      weekly and once sets within the nightly budget; each set has its own
 *      deadline and is read back and checked before it counts; nothing here
 *      touches Google Drive;
 *   3. one child process per destination does all the Drive work, mirror
 *      copies included, under the shared backup lock and one deadline that
 *      ends before Watchman's 08:00 check (scripts/mac-offsite.mjs);
 *   4. a local receipt and one heartbeat line, counts only.
 *
 * Plain files, no encryption, since 2026-10-02 (Anthony's decision).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  LOCK_BUSY_STATUS,
  errorTypeName,
  fileDigest,
  heartbeat,
  loadLedger,
  runNodeChild,
  runUnderLock,
} from "./lib.mjs";
import { importantFreeBytes } from "./drive-state.mjs";
import {
  DESTINATIONS,
  MAC_BACKUP_DIR,
  MAC_HEARTBEAT,
  MAC_HOME,
  MAC_JOB,
  MAC_LOCK_FILE,
  SETS,
  TEST_MODE,
  assertDestinationAllowed,
  isEnabled,
} from "./mac-sets.mjs";
import { probeWorkMarkers, walkSet } from "./mac-walk.mjs";
import {
  checkSnapshot,
  gitFingerprint,
  inspectGitSet,
  snapshotStamp,
  writeGitSnapshot,
  writeSqliteSnapshot,
  writeTarSnapshot,
} from "./mac-snapshot.mjs";
import { PRUNE_HOLD_MS, anchorDue, heartbeatDetail, isDue, pathKey, redReasons, shrinkCheck, stateKey } from "./mac-policy.mjs";
import { buildReceipt, latestReceipt, writeReceipt } from "./mac-receipt.mjs";

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const SHOW_PATHS = args.includes("--paths");
const onlyIndex = args.indexOf("--only");
const ONLY = onlyIndex >= 0 ? new Set(String(args[onlyIndex + 1] ?? "").split(",").filter(Boolean)) : null;

export function formatBytes(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(path.join(MAC_BACKUP_DIR, "state.json"), "utf8"));
  } catch {
    return { sets: {} };
  }
}

/**
 * The state for a real run. If the file is damaged, or missing while Drive
 * already holds this job's snapshots, its seeds, git anchors, shrink holds and
 * clock history are gone: the damaged file is kept aside and pruning stays
 * blocked (`pruneBlocked`) until someone recovers the state and clears it
 * (Section 5 review). Snapshots and copies still run every night.
 */
function loadRunState() {
  const file = path.join(MAC_BACKUP_DIR, "state.json");
  let raw = null;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (raw !== null) {
    try {
      const state = JSON.parse(raw);
      if (state && typeof state === "object" && state.sets && typeof state.sets === "object") return state;
    } catch {
      // damaged, handled below
    }
    const aside = `${file}.damaged-${Date.now()}`;
    fs.renameSync(file, aside);
    return { sets: {}, nights: {}, pruneBlocked: "STATE_DAMAGED" };
  }
  const owned = Object.values(DESTINATIONS).some((dest) => Object.keys(loadLedger(dest.ledgerPath).ledger).length > 0);
  return owned ? { sets: {}, nights: {}, pruneBlocked: "STATE_LOST" } : { sets: {}, nights: {} };
}

async function dryRun() {
  const state = loadState();
  let problems = 0;
  console.log(`Mac data backup — ${new Date().toLocaleString()}  [DRY RUN]`);
  for (const destination of Object.values(DESTINATIONS)) {
    for (const set of SETS.filter((item) => item.destination === destination.name)) {
      if (ONLY && !ONLY.has(set.name)) continue;
      assertDestinationAllowed(set, destination.offsiteDir, destination.offsiteRoot);
      const head = `${destination.name.padEnd(8)} ${set.name.padEnd(24)} ${set.kind.padEnd(6)} ${set.cadence.padEnd(7)}`;
      if (!isEnabled(set)) {
        console.log(`  .. ${head} waiting for answer ${set.enabledBy}`);
        continue;
      }
      if (set.kind === "git") {
        let info;
        try {
          info = await inspectGitSet(set, { home: MAC_HOME });
        } catch (error) {
          problems += 1;
          console.log(`  !! ${head} enabled  could not be inspected (${error.code ?? error.name ?? "Error"})`);
          continue;
        }
        const bad = info.missing > 0 || info.secrets > 0 || info.markers > 0 || info.problems.length > 0;
        if (bad) problems += 1;
        const parts = [`${info.repos} repos`, `unpushed ${formatBytes(info.bundleBytes)}`, `missing ${info.missing}`, `key-shaped text ${info.secrets}`];
        if (set.destination === "personal") parts.push(`work markers ${info.markers}`);
        if (info.problems.length) parts.push(`problems ${info.problems.length}`);
        console.log(`  ${bad ? "!!" : "ok"} ${head} enabled  ${parts.join(" · ")}  due`);
        continue;
      }
      let walk;
      let markers;
      try {
        walk = walkSet(set, { home: MAC_HOME });
        markers = set.destination === "personal" ? await probeWorkMarkers(set, walk, { home: MAC_HOME }) : null;
      } catch (error) {
        problems += 1;
        console.log(`  !! ${head} enabled  could not be walked (${error.code ?? error.name ?? "Error"})`);
        continue;
      }
      const count = walk.files.length + walk.sqliteDbs.length;
      // A missing source fails the set, except in a static set that is already
      // frozen (its seed copy verified on Drive and never pruned; Section 5
      // reports that once, not nightly).
      const frozen = set.static && state.sets?.[set.name]?.frozen === true;
      const missingFails = walk.missing.length > 0 && !frozen;
      const bad = walk.unreadable.length > 0 || count === 0 || missingFails || (markers && markers.total > 0);
      if (bad) problems += 1;
      const prior = state.sets?.[set.name];
      const due = prior?.fingerprint === walk.fingerprint ? `unchanged since ${String(prior.writtenAt ?? "").slice(0, 10)}` : "due";
      const parts = [
        `${count} files`,
        formatBytes(walk.bytes),
        `held back ${walk.heldBack.length}`,
        `excluded ${walk.excludedRegenerable}`,
        `unreadable ${walk.unreadable.length}`,
      ];
      if (walk.sqliteDbs.length) parts.push(`databases snapshotted ${walk.sqliteDbs.length}`);
      if (walk.placeholders) parts.push(`cloud placeholders ${walk.placeholders}`);
      if (walk.missing.length) parts.push(`missing sources ${walk.missing.length}`);
      if (walk.skippedLarge.length) parts.push(`over 50 MB skipped ${walk.skippedLarge.length}`);
      if (walk.partitions) parts.push(`${Object.keys(walk.partitions).length} months`);
      if (markers) parts.push(`work markers ${markers.total}`);
      console.log(`  ${bad ? "!!" : "ok"} ${head} enabled  ${parts.join(" · ")}  ${due}`);
      if (SHOW_PATHS && set.destination === "personal") {
        for (const file of walk.files) console.log(`       ${file.rel}`);
        for (const rel of walk.sqliteDbs) console.log(`       ${rel} (sqlite snapshot)`);
        for (const rel of walk.heldBack) console.log(`       held back: ${rel}`);
        for (const item of walk.unreadable) console.log(`       unreadable (${item.code}): ${item.rel}`);
        for (const rel of walk.missing) console.log(`       missing source: ${rel}`);
      }
    }
  }
  console.log(problems ? `\n${problems} enabled set(s) need attention.` : "\nEvery enabled set is readable.");
  return problems ? 1 : 0;
}

// ------------------------------------------------------------- the real run

const env = process.env;
const DEEP_VERIFY = args.includes("--deep-verify");
const MB = 1024 * 1024;
const GB = 1024 * MB;
const STARTED_AT = Date.now();
// Test hooks are honoured only in a synthetic test home (Section 5 review).
const testHook = (name) => (TEST_MODE ? env[name] : undefined);
const clock = () => (testHook("MAC_BACKUP_TEST_NOW") ? Date.parse(testHook("MAC_BACKUP_TEST_NOW")) + (Date.now() - STARTED_AT) : Date.now());

function beat(ok, detail) {
  heartbeat(ok, detail, { job: MAC_JOB, target: MAC_HEARTBEAT });
}

function saveState(state) {
  fs.mkdirSync(MAC_BACKUP_DIR, { recursive: true, mode: 0o700 });
  const file = path.join(MAC_BACKUP_DIR, "state.json");
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Local time HH:MM today, or three hours from now when that has passed (a daytime run by hand). */
function runDeadline(now) {
  const [hours, minutes] = String(env.MAC_BACKUP_DEADLINE ?? "07:30").split(":").map(Number);
  const deadline = new Date(now);
  deadline.setHours(hours, minutes, 0, 0);
  return deadline.getTime() > now + 30 * 60 * 1000 ? deadline.getTime() : now + 3 * 60 * 60 * 1000;
}

function freeBytes() {
  if (testHook("MAC_BACKUP_TEST_FREE_GB") !== undefined) return Number(testHook("MAC_BACKUP_TEST_FREE_GB")) * GB;
  fs.mkdirSync(MAC_BACKUP_DIR, { recursive: true, mode: 0o700 });
  return importantFreeBytes(MAC_BACKUP_DIR);
}

function withDeadline(ms, work) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return work(controller.signal).finally(() => clearTimeout(timer));
}

async function realRun() {
  // One Mac run at a time (a manual run cannot collide with the 04:30 one).
  const runLock = runUnderLock({
    lockFile: path.join(MAC_BACKUP_DIR, ".mac-run.lock"),
    script: fileURLToPath(import.meta.url),
    argv: args,
    envFlag: "MAC_BACKUP_RUN_LOCK_HELD",
    waitSeconds: 0,
  });
  if (!runLock.held) {
    if (runLock.busy) {
      beat(false, "lock busy: another Mac data run is in progress");
      return 1;
    }
    return runLock.status;
  }

  const now = clock();
  const startedAt = new Date(now).toISOString();
  const runId = snapshotStamp(new Date(now));
  const stamp = runId;
  const summary = {
    sets: [],
    setsTotal: 0,
    setsOk: 0,
    setsFailed: 0,
    setsUnchanged: 0,
    shrunk: [],
    destinations: [],
    seedingBytes: 0,
    diskSkipNights: 0,
    unstableThreeNights: 0,
    lowDisk: false,
  };
  const written = [];

  const state = loadRunState();
  if (state.pruneBlocked) summary.pruneBlocked = state.pruneBlocked;
  state.version = 1;
  state.sets ??= {};
  state.nights ??= {};
  // Names sort by time. If the clock now reads earlier than an earlier run,
  // pruning waits until it has passed that run again (Section 5 review).
  const priorMax = Date.parse(state.nights.maxRunAt ?? "");
  if (!Number.isFinite(priorMax) || now > priorMax) state.nights.maxRunAt = startedAt;
  else summary.clockBehind = true;

  const deadline = runDeadline(now);
  const budget = Number(env.MAC_BACKUP_UPLOAD_BUDGET_MB ?? 4096) * MB;
  const setTimeoutMs = Number(env.MAC_BACKUP_SET_TIMEOUT_MS ?? 30 * 60 * 1000);
  const minFree = Number(env.MAC_BACKUP_MIN_FREE_GB ?? 25) * GB;
  const hardFloor = Number(env.MAC_BACKUP_HARD_FLOOR_GB ?? 12) * GB;
  const free = freeBytes();
  summary.lowDisk = free !== null && free < hardFloor;
  const skipBudgeted = free !== null && free < minFree;
  let diskSkipped = false;
  let used = 0;

  for (const dest of Object.values(DESTINATIONS)) fs.mkdirSync(dest.localDir, { recursive: true, mode: 0o700 });
  console.log(`Mac data backup — ${new Date(now).toLocaleString()}`);

  const order = { nightly: 0, weekly: 1, once: 1 };
  const runnable = SETS.filter((set) => isEnabled(set) && (!ONLY || ONLY.has(set.name)))
    .sort((a, b) => (order[a.cadence] - order[b.cadence]) || ((a.kind === "mirror") - (b.kind === "mirror")));

  const logRecord = (set, record) => {
    console.log(`  ${record.state === "fail" ? "!!" : "ok"} ${set.destination.padEnd(8)} ${set.name.padEnd(24)} ${record.state}${record.code ? ` (${record.code})` : ""}${record.note ? ` · ${record.note}` : ""}`);
  };
  const mirrorRecords = new Map();

  for (const set of runnable) {
    const dest = DESTINATIONS[set.destination];
    const record = { name: set.name, destination: set.destination, state: "ok" };
    summary.sets.push(record);
    summary.setsTotal += 1;
    const budgeted = set.cadence !== "nightly";
    const fail = (code) => {
      record.state = "fail";
      record.code = code;
    };
    if (summary.lowDisk) {
      fail("DISK_NEARLY_FULL");
      summary.setsFailed += 1;
      logRecord(set, record);
      continue;
    }
    if (set.kind === "mirror") {
      // Mirror sets copy straight to Drive, so the offsite child runs them.
      if (budgeted && skipBudgeted) {
        diskSkipped = true;
        record.state = "skipped";
        record.code = "LOW_DISK";
        summary.setsOk += 1;
        logRecord(set, record);
        continue;
      }
      record.state = "offsite";
      mirrorRecords.set(set.name, record);
      continue;
    }
    if (budgeted && skipBudgeted) {
      diskSkipped = true;
      record.state = "skipped";
      record.code = "LOW_DISK";
      summary.setsOk += 1;
      logRecord(set, record);
      continue;
    }
    // Leave the Drive phase at least 45 minutes before the deadline.
    if (clock() > deadline - 45 * 60 * 1000) {
      record.state = "deferred";
      record.code = "DEADLINE";
      summary.setsOk += 1;
      logRecord(set, record);
      continue;
    }
    try {
      await withDeadline(Math.min(setTimeoutMs, Math.max(60_000, deadline - 45 * 60 * 1000 - clock())), async (signal) => {
        const outDir = dest.localDir;
        if (set.kind === "git") {
          const fingerprint = await gitFingerprint(set, { home: MAC_HOME });
          const entry = state.sets[set.name];
          if (!isDue(set, entry, fingerprint, now)) {
            record.state = "unchanged";
            return;
          }
          const anchor = anchorDue(set, entry, now) ? null : entry.anchor;
          const result = await writeGitSnapshot(set, { home: MAC_HOME, outDir, stamp, signal, anchor });
          const check = await checkSnapshot(result.file, result.manifestFile, { signal });
          if (!check.ok) {
            fs.rmSync(result.file, { force: true });
            fs.rmSync(result.manifestFile, { force: true });
            throw Object.assign(new Error(check.reason), { code: "CHECK_FAILED" });
          }
          written.push(writtenEntry(set, result));
          used += result.storedBytes;
          const name = path.basename(result.file);
          const anchorFields = result.manifest.anchor
            ? { anchor: { name, takenAt: new Date(now).toISOString(), tips: result.manifest.tips }, anchors: [...(entry?.anchors ?? []), name].slice(-3) }
            : {};
          // The fingerprint is recorded only for a capture that passed every
          // check, so a failed one is retried the next night (Section 5 review).
          state.sets[set.name] = {
            ...entry,
            ...anchorFields,
            ...(result.ok ? { fingerprint } : {}),
            writtenAt: new Date(now).toISOString(),
            lastName: name,
          };
          if (!result.ok) throw Object.assign(new Error("git capture problems"), { code: "GIT_PROBLEMS" });
          return;
        }

        const walk = walkSet(set, { home: MAC_HOME });
        const key = set.name;
        const entry = state.sets[key];
        const frozen = Boolean(entry?.frozen);
        if (walk.unreadable.length) throw Object.assign(new Error("unreadable files"), { code: "UNREADABLE" });
        if (walk.missing.length && !frozen) throw Object.assign(new Error("a source is missing"), { code: "SOURCE_MISSING" });
        if (walk.missing.length && frozen && !entry.missingReported) {
          // Reported once for a frozen set (Lane 0 finding 10), never nightly red.
          state.sets[key] = { ...entry, missingReported: new Date(now).toISOString() };
          record.note = "source missing, seed kept";
        }
        if (walk.files.length + walk.sqliteDbs.length === 0 && !frozen) throw Object.assign(new Error("resolves to nothing"), { code: "EMPTY" });
        if (set.destination === "personal") {
          const markers = await probeWorkMarkers(set, walk, { home: MAC_HOME });
          if (markers.total > 0) throw Object.assign(new Error("work material in a personal set"), { code: "WORK_MARKER" });
        }

        const units = set.partitionBy && walk.partitions
          ? Object.keys(walk.partitions).sort().map((partition) => ({ partition, key: stateKey(set, partition), files: walk.partitions[partition].files, fingerprint: walk.partitions[partition].fingerprint, bytes: walk.partitions[partition].bytes }))
          : [{ partition: null, key, files: walk.files, fingerprint: walk.fingerprint, bytes: walk.bytes }];
        let wroteAny = false;
        for (const unit of units) {
          const unitEntry = state.sets[unit.key];
          if (!isDue(set, unitEntry, unit.fingerprint, now, { partition: unit.partition })) continue;
          if (budgeted && used > 0 && used + unit.bytes > budget) {
            summary.seedingBytes += unit.bytes;
            record.note = "seeding";
            continue;
          }
          let hold = unitEntry?.pruneHoldUntil;
          if (set.kind === "tar") {
            const drop = shrinkCheck(unitEntry, unit.files.length, unit.bytes);
            if (drop !== null) {
              summary.shrunk.push(set.name);
              hold = new Date(now + PRUNE_HOLD_MS).toISOString();
              record.note = `shrank ${drop} percent; pruning paused`;
            }
          }
          const result = set.kind === "sqlite"
            ? await writeSqliteSnapshot(set, { home: MAC_HOME, outDir, stamp, signal, timeoutMs: setTimeoutMs })
            : await writeTarSnapshot(set, walk, { home: MAC_HOME, outDir, stamp, signal, partition: unit.partition, files: unit.files, sqliteTimeoutMs: setTimeoutMs });
          const check = await checkSnapshot(result.file, result.manifestFile, { signal });
          if (!check.ok && !check.integrityOnly) {
            fs.rmSync(result.file, { force: true });
            fs.rmSync(result.manifestFile, { force: true });
            throw Object.assign(new Error(check.reason), { code: "CHECK_FAILED" });
          }
          // A database that fails integrity_check is kept (it may be the only
          // copy) and still reported as failed below, as the church job does.
          written.push(writtenEntry(set, result));
          used += result.storedBytes;
          wroteAny = true;
          const unstable = {};
          for (const rel of [...(result.manifest.unstable ?? []), ...(result.manifest.torn ?? [])]) {
            const id = pathKey(set.name, rel);
            unstable[id] = (unitEntry?.unstable?.[id] ?? 0) + 1;
            if (unstable[id] >= 3) summary.unstableThreeNights += 1;
          }
          if (result.degraded) record.degraded = true;
          const name = path.basename(result.file);
          state.sets[unit.key] = {
            ...unitEntry,
            ...(result.ok ? { fingerprint: unit.fingerprint } : {}),
            writtenAt: new Date(now).toISOString(),
            lastName: name,
            files: unit.files.length,
            bytes: unit.bytes,
            unstable,
            ...(hold ? { pruneHoldUntil: hold } : {}),
            // Lane 0 finding 10: the first snapshot of a static or once set
            // is its seed, pinned from the moment it is written.
            ...((set.static || set.cadence === "once") && !unitEntry?.seed ? { seed: name } : {}),
          };
          if (!result.ok) throw Object.assign(new Error(result.problems.join(", ")), { code: "SNAPSHOT_PROBLEM" });
        }
        if (!wroteAny && record.state === "ok" && !record.note) record.state = "unchanged";
      });
    } catch (error) {
      fail(error.code === "ABORT_ERR" ? "SET_TIMEOUT" : (error.code ?? error.name ?? "Error"));
    }
    if (record.state === "fail") summary.setsFailed += 1;
    else summary.setsOk += 1;
    if (record.state === "unchanged") summary.setsUnchanged += 1;
    logRecord(set, record);
  }

  state.nights.diskSkipNights = diskSkipped ? (state.nights.diskSkipNights ?? 0) + 1 : 0;
  summary.diskSkipNights = state.nights.diskSkipNights;
  saveState(state);

  // ---------------------------------------------------------- offsite phase
  // One absolute deadline for both destinations, lock wait included, so the
  // shared church lock is never held past it (Section 5 review).
  beat(false, "offsite phase started");
  const lockWaitSeconds = Number(env.MAC_BACKUP_LOCK_WAIT_SECONDS ?? 3600);
  const offsiteCap = Number(env.MAC_BACKUP_OFFSITE_TIMEOUT_MS ?? 60 * 60 * 1000);
  fs.mkdirSync(path.dirname(MAC_LOCK_FILE), { recursive: true, mode: 0o700 });
  let budgetLeft = Math.max(0, budget - used);
  // One file larger than the whole budget may go per night, and only if
  // nothing else has used the budget yet.
  let oversizedAllowed = used === 0;
  for (const dest of Object.values(DESTINATIONS)) {
    const remaining = deadline - clock();
    if (remaining < 60_000) {
      // No Drive step starts after the deadline (Section 5 review).
      summary.destinations.push({ name: dest.name, syncOk: false, timedOut: true, errors: 1, errorCodes: ["offsite:DEADLINE_PASSED"] });
      continue;
    }
    const timeoutMs = Math.min(remaining, offsiteCap + lockWaitSeconds * 1000);
    const wait = Math.max(0, Math.min(lockWaitSeconds, Math.floor((timeoutMs - 60_000) / 1000)));
    const child = await runNodeChild({
      script: fileURLToPath(new URL("./mac-offsite.mjs", import.meta.url)),
      args: [
        "--dest", dest.name,
        "--budget-bytes", String(budgetLeft),
        ...(oversizedAllowed ? ["--oversized-allowed"] : []),
        ...(DEEP_VERIFY ? ["--deep-verify"] : []),
      ],
      wrap: ["/usr/bin/lockf", "-s", "-k", "-t", String(wait), MAC_LOCK_FILE],
      timeoutMs,
    });
    const report = child.result ?? { name: dest.name, syncOk: false, errors: 1, errorCodes: ["child:NO_RESULT"], mirror: [] };
    report.timedOut = child.timedOut;
    report.lockBusy = !child.timedOut && child.code === LOCK_BUSY_STATUS;
    if (report.timedOut) beat(false, `offsite phase timed out (${dest.name})`);
    budgetLeft = Math.max(0, budgetLeft - (report.mirrorBytes ?? 0));
    if ((report.mirrorBytes ?? 0) > 0) oversizedAllowed = false;
    summary.seedingBytes += report.seedingBytes ?? 0;
    for (const mirror of report.mirror ?? []) {
      const record = mirrorRecords.get(mirror.name);
      if (!record) continue;
      record.state = mirror.state === "fail" ? "fail" : mirror.copied || mirror.adopted ? "ok" : mirror.deferred ? "ok" : "unchanged";
      if (mirror.code) record.code = mirror.code;
      if (mirror.deferred) record.note = "seeding";
    }
    const { mirror: _mirror, ...counts } = report;
    summary.destinations.push(counts);
  }
  for (const record of mirrorRecords.values()) {
    if (record.state === "offsite") {
      // The child never reported this set (timed out or failed before it).
      record.state = "fail";
      record.code = "OFFSITE_NOT_RUN";
    }
    if (record.state === "fail") summary.setsFailed += 1;
    else summary.setsOk += 1;
    if (record.state === "unchanged") summary.setsUnchanged += 1;
    const set = SETS.find((item) => item.name === record.name);
    logRecord(set, record);
  }

  // A static or once set is frozen once its seed is verified and uploaded.
  for (const set of SETS.filter((item) => item.static || item.cadence === "once")) {
    const entry = state.sets[set.name];
    if (!entry?.seed || entry.frozen) continue;
    const dest = DESTINATIONS[set.destination];
    const ledger = loadLedger(dest.ledgerPath).ledger;
    let track = {};
    try {
      track = JSON.parse(fs.readFileSync(path.join(dest.localDir, ".upload-state.json"), "utf8"));
    } catch {
      track = {};
    }
    if (ledger[entry.seed] && track[entry.seed]?.uploadedAt) state.sets[set.name] = { ...entry, frozen: true };
  }
  saveState(state);

  const reasons = redReasons(summary);
  const detail = heartbeatDetail(summary);
  try {
    writeReceipt(path.join(MAC_BACKUP_DIR, "receipts"), buildReceipt({ runId, startedAt, finishedAt: new Date(clock()).toISOString(), summary, written, reasons }));
  } catch (error) {
    reasons.push(`receipt not written (${error.code ?? error.name})`);
  }
  console.log(`\n${reasons.length ? "FAILED" : "Complete"}: ${detail}`);
  beat(reasons.length === 0, detail);
  return reasons.length ? 1 : 0;
}

function writtenEntry(set, result) {
  return {
    destination: set.destination,
    kind: set.kind,
    storedBytes: result.storedBytes,
    sha256: fileDigest(result.file),
  };
}

/** `--status`: the last heartbeat and receipt, counts only. Reads local files; touches nothing. */
function status() {
  let last = null;
  try {
    const lines = fs.readFileSync(MAC_HEARTBEAT, "utf8").trim().split("\n");
    for (let i = lines.length - 1; i >= 0 && !last; i -= 1) {
      const line = JSON.parse(lines[i]);
      if (line.job === MAC_JOB) last = line;
    }
  } catch {
    last = null;
  }
  console.log(last ? `Last heartbeat ${last.ts}: ${last.ok ? "ok" : "RED"} · ${last.detail}` : "No Mac data heartbeat yet.");
  const receipt = latestReceipt(path.join(MAC_BACKUP_DIR, "receipts"));
  if (!receipt) {
    console.log("No receipt yet.");
    return 0;
  }
  const states = receipt.sets.reduce((acc, item) => ({ ...acc, [item.state]: (acc[item.state] ?? 0) + 1 }), {});
  console.log(`Last run ${receipt.runId}: ${receipt.ok ? "ok" : `FAILED (${receipt.reasons.join(", ")})`}`);
  console.log(`  sets: ${Object.entries(states).map(([key, count]) => `${count} ${key}`).join(", ")}`);
  console.log(`  written: ${receipt.written.length} files, ${formatBytes(receipt.written.reduce((sum, item) => sum + item.storedBytes, 0))}`);
  for (const dest of receipt.destinations) {
    console.log(`  ${dest.name}: ${dest.syncOk ? "synced" : "SYNC FAILED"} · ${dest.verified} verified · ${dest.awaitingUpload} awaiting upload · ${dest.reread} re-read · oldest read ${dest.oldestReadDays} days`);
  }
  if (receipt.seedingBytes > 0) console.log(`  seeding: ${formatBytes(receipt.seedingBytes)} left`);
  return 0;
}

if (args.includes("--status")) {
  process.exit(status());
}
if (DRY_RUN) {
  process.exit(await dryRun());
}
process.on("uncaughtException", (error) => {
  beat(false, `crashed (${errorTypeName(error)})`);
  process.exit(1);
});
process.on("unhandledRejection", (error) => {
  beat(false, `crashed (${errorTypeName(error)})`);
  process.exit(1);
});
process.exit(await realRun());
