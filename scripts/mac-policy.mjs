/**
 * The Mac data job's rules, as pure functions so they can be tested without a
 * Mac, a Drive or a clock: which sets are due tonight, what Drive keeps, when
 * the heartbeat turns red, and what the heartbeat says.
 */
import { createHash } from "node:crypto";

import { isoWeek, selectRetention } from "./lib.mjs";
import { parseSnapshotName, snapshotGroupKey } from "./mac-snapshot.mjs";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
export const WEEK_MS = 7 * DAY_MS;
export const UPLOAD_GRACE_MS = 48 * HOUR_MS;
export const REREAD_RED_DAYS = 120;
export const SHRINK_LIMIT = 0.3;
export const PRUNE_HOLD_MS = 30 * DAY_MS;
export const ANCHOR_EVERY_MS = 30 * DAY_MS;

/** A git set takes a full-history anchor monthly, and whenever a repo is not yet covered. */
export function anchorDue(set, entry, now) {
  const anchor = entry?.anchor;
  if (!anchor?.name || !anchor.tips) return true;
  if (now - Date.parse(anchor.takenAt) >= ANCHOR_EVERY_MS) return true;
  return set.git.repos.some((repo) => !anchor.tips[repo]);
}

export function stateKey(set, partition = null) {
  return partition ? `${set.name}.m${partition}` : set.name;
}

/**
 * Is this set (or month partition) due tonight?
 *   nightly         its fingerprint changed (or it was never written)
 *   weekly, static  changed AND the newest snapshot is at least 7 days old, so
 *                   a missed Sunday catches up the next night (plan D5)
 *   once            never written yet
 * A month partition follows the weekly rule (closed months simply stop
 * changing, so they stop being written).
 */
export function isDue(set, entry, fingerprint, now, { partition = null } = {}) {
  if (!entry?.writtenAt) return true;
  if (set.cadence === "once") return false;
  if (entry.fingerprint === fingerprint) return false;
  if (set.cadence === "nightly" && !partition) return true;
  // One hour of slack so a run that starts a little earlier than last week's still counts.
  return now - Date.parse(entry.writtenAt) >= WEEK_MS - HOUR_MS;
}

/** Plan D5 and Lane 0 finding 10: what Drive keeps for one group. */
export function retentionFor(set, key, entry) {
  // Seeds of static sets, and the last three git anchors (every incremental
  // git bundle builds on its anchor), are never pruned.
  const pinned = [...(entry?.seed ? [entry.seed] : []), ...(entry?.anchors ?? [])];
  if (key !== set.name) return { latest: 2, pinned };
  if (set.cadence === "nightly") return { daily: 14, weekly: 8, pinned };
  if (set.cadence === "once") return { latest: 1, pinned };
  return { latest: 8, pinned };
}

/** Snapshot data names this job owns (manifests and indexes are handled with their data). */
export function ownsDataName(name) {
  return Boolean(parseSnapshotName(name)?.data);
}

/**
 * Group Drive data names by set and partition and apply each group's
 * retention. Groups whose set is unknown, or whose prune is on hold (a sudden
 * shrink, Lane 0 finding 10), keep everything.
 */
export function pruneGroups(names, sets, state, now) {
  const bySet = new Map(sets.map((set) => [set.name, set]));
  const groups = new Map();
  for (const name of names) {
    if (!ownsDataName(name)) continue;
    const key = snapshotGroupKey(name);
    const parsed = parseSnapshotName(name);
    if (!bySet.has(parsed.set)) continue;
    if (!groups.has(key)) groups.set(key, { set: bySet.get(parsed.set), entries: [] });
    groups.get(key).entries.push({ name, date: parsed.date.toISOString() });
  }
  const result = [];
  const held = [];
  for (const [key, { set, entries }] of groups) {
    const entry = state?.sets?.[key];
    if (entry?.pruneHoldUntil && Date.parse(entry.pruneHoldUntil) > now) {
      held.push(key);
      continue;
    }
    result.push({ key, ...selectRetention(entries, retentionFor(set, key, entry)) });
  }
  return { groups: result, held };
}

/**
 * Lane 0 finding 10: a tar set whose file count or bytes dropped more than
 * 30 percent since its last snapshot raises an alarm and pauses pruning.
 */
export function shrinkCheck(previous, files, bytes) {
  if (!previous || !previous.files || !previous.bytes) return null;
  const fileDrop = 1 - files / previous.files;
  const byteDrop = 1 - bytes / previous.bytes;
  const drop = Math.max(fileDrop, byteDrop);
  return drop > SHRINK_LIMIT ? Math.round(drop * 100) : null;
}

/** A stable, path-free key for a file, for the "same file unstable 3 nights" rule. */
export function pathKey(setName, rel) {
  return createHash("sha256").update(`${setName}\0${rel}`).digest("hex").slice(0, 16);
}

/**
 * Every reason tonight's heartbeat must be red (plan Section 5 and Lane 0
 * findings 1, 5, 10). An empty list means ok, even while seeding.
 */
export function redReasons(summary) {
  const reasons = [];
  if (summary.lockBusy) reasons.push("lock busy");
  if (summary.passphraseMissing) reasons.push("passphrase unavailable");
  if (summary.setsFailed > 0) reasons.push(`${summary.setsFailed} set${summary.setsFailed === 1 ? "" : "s"} failed`);
  for (const dest of summary.destinations ?? []) {
    if (!dest.syncOk) reasons.push(`${dest.name} sync failed`);
    if (dest.timedOut) reasons.push(`${dest.name} offsite phase timed out`);
    if (dest.lockBusy) reasons.push(`${dest.name} lock busy`);
    if ((dest.notUploadedOverdue ?? 0) > 0) reasons.push(`${dest.name} ${dest.notUploadedOverdue} not uploaded after 48 hours`);
    if ((dest.mismatches ?? 0) > 0) reasons.push(`${dest.name} ${dest.mismatches} Drive re-read mismatch`);
    if ((dest.oldestReadDays ?? 0) > REREAD_RED_DAYS) reasons.push(`${dest.name} a file unread for ${dest.oldestReadDays} days`);
    if ((dest.errors ?? 0) > 0) reasons.push(`${dest.name} ${dest.errors} offsite step error`);
  }
  if ((summary.diskSkipNights ?? 0) >= 3) reasons.push("weekly work skipped for disk space 3 nights running");
  if ((summary.unstableThreeNights ?? 0) > 0) reasons.push(`${summary.unstableThreeNights} file changing during every read for 3 nights`);
  if ((summary.shrunk ?? []).length) reasons.push(`${summary.shrunk.length} set shrank sharply`);
  if (summary.lowDisk) reasons.push("disk nearly full");
  return reasons;
}

/**
 * Counts only, never a path or a file name (plan D4). Uses "of", not "/",
 * so nothing in it looks like a path (Lane 0 finding 18).
 */
export function heartbeatDetail(summary) {
  const parts = [];
  parts.push(`${summary.setsOk} of ${summary.setsTotal} sets ok (${summary.setsUnchanged} unchanged)`);
  for (const dest of summary.destinations ?? []) parts.push(`${dest.name} ${dest.verified ?? 0} verified`);
  if (summary.seedingBytes > 0) parts.push(`seeding ${(summary.seedingBytes / 1024 ** 3).toFixed(1)} GB left`);
  const awaiting = (summary.destinations ?? []).reduce((sum, dest) => sum + (dest.awaitingUpload ?? 0), 0);
  parts.push(`${awaiting} awaiting upload`);
  const reasons = redReasons(summary);
  if (reasons.length) parts.push(`FAILED: ${reasons.join(", ")}`);
  return parts.join(" · ").replace(/\//g, " of ");
}

export function weekOf(date) {
  return isoWeek(date);
}
