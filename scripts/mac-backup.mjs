#!/usr/bin/env node
/**
 * Nightly encrypted backup of the data on this Mac that exists nowhere else.
 * A separate job from scripts/backup.mjs (plan D1), sharing its passphrase,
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
 *   1. one Mac run at a time (its own run lock), passphrase (never generated),
 *      free space as macOS counts it for important work;
 *   2. snapshots into the local staging folders, nightly sets first, then due
 *      weekly and once sets, then mirrors within the nightly upload budget;
 *      each set has its own deadline and is decrypted and checked before it
 *      counts; nothing here touches Google Drive;
 *   3. one child process per destination does all the Drive work under the
 *      shared backup lock and a deadline that ends before Watchman's 08:00
 *      check (scripts/mac-offsite.mjs);
 *   4. a local receipt and one heartbeat line, counts only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  LOCK_BUSY_STATUS,
  errorTypeName,
  fileDigest,
  heartbeat,
  loadLedger,
  requirePassphrase,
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
import {
  loadMirrorState,
  mirrorNameKey,
  planMirror,
  recordMirrorWrite,
  restoreMirrorObject,
  saveMirrorState,
  writeMirrorIndex,
  writeMirrorObject,
} from "./mac-mirror.mjs";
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
const clock = () => (env.MAC_BACKUP_TEST_NOW ? Date.parse(env.MAC_BACKUP_TEST_NOW) + (Date.now() - STARTED_AT) : Date.now());
const STARTED_AT = Date.now();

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
  if (env.MAC_BACKUP_TEST_FREE_GB !== undefined) return Number(env.MAC_BACKUP_TEST_FREE_GB) * GB;
  fs.mkdirSync(MAC_BACKUP_DIR, { recursive: true, mode: 0o700 });
  return importantFreeBytes(MAC_BACKUP_DIR);
}

function withDeadline(ms, work) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return work(controller.signal).finally(() => clearTimeout(timer));
}

async function verifyMirrorObject(file, expectedSha, pass) {
  try {
    await restoreMirrorObject(file, pass, null, { expectedSha256: expectedSha });
    return true;
  } catch {
    return false;
  }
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

  const startedAt = new Date(clock()).toISOString();
  const runId = snapshotStamp(new Date(clock()));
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

  let pass;
  try {
    pass = requirePassphrase();
  } catch {
    summary.passphraseMissing = true;
    const reasons = redReasons(summary);
    beat(false, heartbeatDetail(summary));
    console.error(`!! ${reasons.join(", ")}`);
    return 1;
  }

  const state = loadState();
  state.sets ??= {};
  state.nights ??= {};
  const now = clock();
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
  const nameKey = mirrorNameKey(pass);
  console.log(`Mac data backup — ${new Date(now).toLocaleString()}`);

  const order = { nightly: 0, weekly: 1, once: 1 };
  const runnable = SETS.filter((set) => isEnabled(set) && (!ONLY || ONLY.has(set.name)))
    .sort((a, b) => (order[a.cadence] - order[b.cadence]) || ((a.kind === "mirror") - (b.kind === "mirror")));

  const logRecord = (set, record) => {
    console.log(`  ${record.state === "fail" ? "!!" : "ok"} ${set.destination.padEnd(8)} ${set.name.padEnd(24)} ${record.state}${record.code ? ` (${record.code})` : ""}${record.note ? ` · ${record.note}` : ""}`);
  };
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
    if (budgeted && skipBudgeted) {
      diskSkipped = true;
      record.state = "skipped";
      record.code = "LOW_DISK";
      summary.setsOk += 1;
      logRecord(set, record);
      continue;
    }
    if (budgeted && clock() > deadline - 75 * 60 * 1000) {
      record.state = "deferred";
      record.code = "DEADLINE";
      summary.setsOk += 1;
      logRecord(set, record);
      continue;
    }
    try {
      await withDeadline(setTimeoutMs, async (signal) => {
        const outDir = dest.localDir;
        if (set.kind === "git") {
          const fingerprint = await gitFingerprint(set, { home: MAC_HOME });
          const entry = state.sets[set.name];
          if (!isDue(set, entry, fingerprint, now)) {
            record.state = "unchanged";
            return;
          }
          const anchor = anchorDue(set, entry, now) ? null : entry.anchor;
          const result = await writeGitSnapshot(set, { home: MAC_HOME, outDir, stamp, pass, signal, anchor });
          const check = await checkSnapshot(result.file, result.manifestFile, pass, { signal });
          if (!check.ok) {
            fs.rmSync(result.file, { force: true });
            fs.rmSync(result.manifestFile, { force: true });
            throw Object.assign(new Error(check.reason), { code: "CHECK_FAILED" });
          }
          written.push(writtenEntry(set, result));
          used += result.encryptedBytes;
          const name = path.basename(result.file);
          const anchorFields = result.manifest.anchor
            ? { anchor: { name, takenAt: new Date(now).toISOString(), tips: result.manifest.tips }, anchors: [...(entry?.anchors ?? []), name].slice(-3) }
            : {};
          state.sets[set.name] = { ...entry, ...anchorFields, fingerprint, writtenAt: new Date(now).toISOString(), lastName: name };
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

        if (set.kind === "mirror") {
          const statePath = path.join(MAC_BACKUP_DIR, "mirror-state", `${set.name}.json`);
          const mirrorState = loadMirrorState(statePath);
          const ledger = loadLedger(dest.ledgerPath).ledger;
          const existingNames = new Set([...Object.keys(ledger), ...fs.readdirSync(outDir)]);
          const plan = planMirror(set, walk, mirrorState, { nameKey, budgetBytes: Math.max(0, budget - used), now, existingNames });
          if (used >= budget && plan.todo.length) {
            summary.seedingBytes += plan.bytes;
            plan.todo = [];
          }
          for (const file of plan.adopted) recordMirrorWrite(mirrorState, file, null, now);
          let changed = plan.adopted.length > 0;
          for (const file of plan.todo) {
            if (signal.aborted) throw Object.assign(new Error("set timed out"), { code: "SET_TIMEOUT" });
            const result = await writeMirrorObject(set, file, { home: MAC_HOME, outDir, pass, signal });
            if (result.changed) continue;
            if (!(await verifyMirrorObject(result.file, result.contentSha256, pass))) {
              fs.rmSync(result.file, { force: true });
              throw Object.assign(new Error("a mirror object did not verify"), { code: "CHECK_FAILED" });
            }
            recordMirrorWrite(mirrorState, file, result, now);
            used += result.encryptedBytes;
            written.push({ name: path.basename(result.file), destination: set.destination, encryptedBytes: result.encryptedBytes, encryptedSha256: fileDigest(result.file) });
            changed = true;
          }
          summary.seedingBytes += plan.deferredBytes;
          if (changed || !entry?.writtenAt) {
            const index = writeMirrorIndex(set, walk, mirrorState, { nameKey, outDir, stamp, pass });
            written.push({ name: path.basename(index), destination: set.destination, encryptedBytes: fs.statSync(index).size, encryptedSha256: fileDigest(index) });
            state.sets[key] = { ...entry, writtenAt: new Date(now).toISOString(), lastName: path.basename(index) };
          } else {
            record.state = "unchanged";
          }
          saveMirrorState(statePath, mirrorState);
          return;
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
            ? await writeSqliteSnapshot(set, { home: MAC_HOME, outDir, stamp, pass, signal, timeoutMs: setTimeoutMs })
            : await writeTarSnapshot(set, walk, { home: MAC_HOME, outDir, stamp, pass, signal, partition: unit.partition, files: unit.files, sqliteTimeoutMs: setTimeoutMs });
          const check = await checkSnapshot(result.file, result.manifestFile, pass, { signal });
          if (!check.ok && !check.integrityOnly) {
            fs.rmSync(result.file, { force: true });
            fs.rmSync(result.manifestFile, { force: true });
            throw Object.assign(new Error(check.reason), { code: "CHECK_FAILED" });
          }
          // A database that fails integrity_check is kept (it may be the only
          // copy) and still reported as failed below, as the church job does.
          written.push(writtenEntry(set, result));
          used += result.encryptedBytes;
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
            fingerprint: unit.fingerprint,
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
  beat(false, "offsite phase started");
  const lockWaitSeconds = Number(env.MAC_BACKUP_LOCK_WAIT_SECONDS ?? 3600);
  fs.mkdirSync(path.dirname(MAC_LOCK_FILE), { recursive: true, mode: 0o700 });
  const offsiteTimeout = Number(env.MAC_BACKUP_OFFSITE_TIMEOUT_MS ?? 60 * 60 * 1000);
  for (const dest of Object.values(DESTINATIONS)) {
    const remaining = Math.max(5 * 60 * 1000, deadline - clock());
    const child = await runNodeChild({
      script: fileURLToPath(new URL("./mac-offsite.mjs", import.meta.url)),
      args: ["--dest", dest.name, ...(DEEP_VERIFY ? ["--deep-verify"] : [])],
      wrap: ["/usr/bin/lockf", "-s", "-k", "-t", String(lockWaitSeconds), MAC_LOCK_FILE],
      timeoutMs: Math.min(offsiteTimeout + lockWaitSeconds * 1000, remaining + lockWaitSeconds * 1000),
    });
    const report = child.result ?? { name: dest.name, syncOk: false, errors: 1, errorCodes: ["child:NO_RESULT"], retiredMirrorNames: [] };
    report.timedOut = child.timedOut;
    report.lockBusy = !child.timedOut && child.code === LOCK_BUSY_STATUS;
    if (report.timedOut) beat(false, `offsite phase timed out (${dest.name})`);
    summary.destinations.push(report);
    for (const set of SETS.filter((item) => item.kind === "mirror" && item.destination === dest.name)) {
      const statePath = path.join(MAC_BACKUP_DIR, "mirror-state", `${set.name}.json`);
      if (!report.retiredMirrorNames?.length || !fs.existsSync(statePath)) continue;
      const mirrorState = loadMirrorState(statePath);
      const retired = new Set(report.retiredMirrorNames);
      mirrorState.superseded = mirrorState.superseded.filter((item) => !retired.has(item.name));
      saveMirrorState(statePath, mirrorState);
    }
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
    name: path.basename(result.file),
    destination: set.destination,
    encryptedBytes: result.encryptedBytes,
    encryptedSha256: fileDigest(result.file),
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
  console.log(`  written: ${receipt.written.length} encrypted files, ${formatBytes(receipt.written.reduce((sum, item) => sum + item.encryptedBytes, 0))}`);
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
