/**
 * What the Google Drive app (a macOS File Provider) says about a file.
 *
 * Measured 2026-10-02, and the reason this module exists (Lane 0 finding 1):
 * the Drive item-id xattr (com.google.drivefs.item-id#S) is missing on 36 of
 * the 405 church files that are uploaded, so it cannot be the upload signal.
 * File Provider's own NSURLUbiquitousItemIsUploadedKey can. Proven on a fresh
 * 30 MB random probe file in a scratch Drive folder the same day:
 *
 *   86 ms     uploaded=false uploading=false  (just written)
 *   3.4 s     uploaded=false uploading=true   (upload in flight)
 *   21.4 s    uploaded=true  uploading=false  (item id appeared too)
 *
 * Evicting that file (NSFileManager evictUbiquitousItemAtURL) dropped it to 0
 * local blocks and DownloadingStatus NotDownloaded; reading it back took 1.9 s
 * and returned the same SHA-256, so a read after eviction is a genuine read
 * from Google. The item id is kept only as optional extra evidence.
 *
 * Everything goes through /usr/bin/osascript (JavaScript for Automation), one
 * call per batch of paths. Each helper takes an injectable `exec` so tests run
 * without the real Drive.
 */
import { execFileSync } from "node:child_process";

const BATCH = 200;

const STATE_SCRIPT = `
ObjC.import("Foundation");
function run(argv) {
  const fields = ["NSURLIsUbiquitousItemKey", "NSURLUbiquitousItemIsUploadedKey", "NSURLUbiquitousItemIsUploadingKey", "NSURLUbiquitousItemDownloadingStatusKey"];
  const keys = $(fields.map(field => $[field]));
  const out = [];
  for (const p of argv) {
    const url = $.NSURL.fileURLWithPath(p);
    const values = url.resourceValuesForKeysError(keys, Ref());
    if (values && !values.isNil()) {
      out.push(ObjC.deepUnwrap(values));
      continue;
    }
    // A failed combined read can still yield some values individually.
    const row = {};
    for (const k of fields) {
      const v = Ref(); const e = Ref();
      row[k] = url.getResourceValueForKeyError(v, $[k], e) ? ObjC.deepUnwrap(v[0]) : null;
    }
    out.push(row);
  }
  return JSON.stringify(out);
}`;

const EVICT_SCRIPT = `
ObjC.import("Foundation");
function run(argv) {
  const fm = $.NSFileManager.defaultManager;
  return JSON.stringify(argv.map((p) => {
    const e = Ref();
    return fm.evictUbiquitousItemAtURLError($.NSURL.fileURLWithPath(p), e) === true;
  }));
}`;

const FREE_SCRIPT = `
ObjC.import("Foundation");
function run(argv) {
  const v = Ref(); const e = Ref();
  const ok = $.NSURL.fileURLWithPath(argv[0]).getResourceValueForKeyError(v, $.NSURLVolumeAvailableCapacityForImportantUsageKey, e);
  return JSON.stringify(ok ? ObjC.deepUnwrap(v[0]) : null);
}`;

function osa(script, args, exec) {
  const out = exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(String(out).trim());
}

function readUploadRows(paths, exec) {
  try {
    return osa(STATE_SCRIPT, paths, exec);
  } catch (error) {
    if (error.code !== "ETIMEDOUT" || paths.length === 1) throw error;
    const middle = Math.floor(paths.length / 2);
    return [
      ...readUploadRows(paths.slice(0, middle), exec),
      ...readUploadRows(paths.slice(middle), exec),
    ];
  }
}

/**
 * Upload state for each path, as a Map path -> state:
 *   { ubiquitous, uploaded, uploading, downloaded }
 * `uploaded` is true only when File Provider says so. A path outside Drive,
 * or one that could not be read, reports uploaded: false.
 */
export function driveUploadState(paths, { exec = execFileSync } = {}) {
  const states = new Map();
  for (let i = 0; i < paths.length; i += BATCH) {
    const batch = paths.slice(i, i + BATCH);
    const rows = readUploadRows(batch, exec);
    batch.forEach((file, index) => {
      const row = rows[index] ?? {};
      states.set(file, {
        ubiquitous: row.NSURLIsUbiquitousItemKey === true,
        uploaded: row.NSURLIsUbiquitousItemKey === true && row.NSURLUbiquitousItemIsUploadedKey === true,
        uploading: row.NSURLUbiquitousItemIsUploadingKey === true,
        downloaded: row.NSURLUbiquitousItemDownloadingStatusKey === "NSURLUbiquitousItemDownloadingStatusCurrent",
      });
    });
  }
  return states;
}

/** Optional extra evidence only: the Drive item id, or "" when absent. */
export function driveItemId(file, { exec = execFileSync } = {}) {
  try {
    return String(
      exec("/usr/bin/xattr", ["-p", "com.google.drivefs.item-id#S", file], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 30_000,
      })
    ).trim();
  } catch {
    return "";
  }
}

/**
 * Drop the local cached copy of uploaded Drive files (the cloud copy stays).
 * Returns a Map path -> true when File Provider accepted the eviction.
 * Never call this on a file that is not uploaded: File Provider refuses, but
 * the caller should not rely on that.
 */
export function evictFromDrive(paths, { exec = execFileSync } = {}) {
  const result = new Map();
  for (let i = 0; i < paths.length; i += BATCH) {
    const batch = paths.slice(i, i + BATCH);
    const rows = osa(EVICT_SCRIPT, batch, exec);
    batch.forEach((file, index) => result.set(file, rows[index] === true));
  }
  return result;
}

/**
 * Free space as macOS counts it for important work, which includes purgeable
 * space (the Drive cache, local snapshots). statfs-style free space is much
 * lower and would trip the disk guard for space macOS can reclaim on demand.
 * Returns bytes, or null when the value could not be read.
 */
export function importantFreeBytes(dir, { exec = execFileSync } = {}) {
  try {
    const value = osa(FREE_SCRIPT, [dir], exec);
    return Number.isFinite(Number(value)) && value !== null ? Number(value) : null;
  } catch {
    return null;
  }
}
