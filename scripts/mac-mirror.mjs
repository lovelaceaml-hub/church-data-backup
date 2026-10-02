/**
 * Mirror sets: big, rarely changing media (AI pictures and videos, concert
 * packages) copied to Google Drive as ORDINARY files in ordinary folders, so
 * Anthony can open them straight from Drive:
 *
 *   <destination folder>/<set>/<the file's path under HOME>
 *
 * (a leading dot in a name becomes "%2E" and every "%" becomes "%25", because
 * Drive hides dot folders; the encoding is reversible, so two different files
 * can never share a Drive path). Since 2026-10-02 nothing is encrypted (Anthony's decision), which
 * made the earlier object names, index files and per-object headers
 * unnecessary.
 *
 * Rules kept from the plan: a file is copied once it has been unchanged for
 * `settleHours`, oldest first, within the night's budget (the first file of a
 * night may exceed it); every copy is read back from Drive and hash-checked
 * before its ledger row is written; a source file that changed during the
 * copy is not counted and is retried another night; deleting a source file
 * never deletes its Drive copy. A changed file replaces its Drive copy in
 * place (Google Drive keeps the earlier version in its version history).
 *
 * All of this runs in the offsite child (scripts/mac-offsite.mjs), because it
 * writes to Drive.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { fileDigest, makeLedgerRow, saveLedgerAtomic } from "./lib.mjs";
import { openNoFollow } from "./mac-snapshot.mjs";

/** The ledger key, which is also the path under the destination folder. */
export function mirrorKey(setName, rel) {
  return [setName, ...rel.split("/").map((segment) => segment.replace(/%/g, "%25").replace(/^\./, "%2E"))].join("/");
}

/** The inverse of mirrorKey's path encoding (for restores). */
export function mirrorRelOf(key) {
  return key.split("/").slice(1).map((segment) => segment.replace(/^%2E/, ".").replace(/%25/g, "%")).join("/");
}

/** The mirror set a ledger key belongs to, or null. */
export function mirrorSetOf(key, mirrorSetNames) {
  const first = key.split("/")[0];
  return key.includes("/") && mirrorSetNames.includes(first) ? first : null;
}

export function sourceStamp(stat) {
  return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
}

/**
 * Which files to copy tonight: changed since their last verified copy (the
 * ledger row's source stamp), settled, oldest first, within the budget.
 */
export function planMirror(set, walk, ledger, {
  budgetBytes,
  now = Date.now(),
  settleHours = set.mirror?.settleHours ?? 24,
  onDrive,
  // A file whose Drive copy has gone missing is copied again, not "up to date".
  existsOnDrive = () => true,
  // The one file per night allowed to exceed the whole budget, shared by every
  // mirror set of both destinations (Section 5 review).
  oversizedAllowed = true,
} = {}) {
  const plan = { todo: [], upToDate: 0, settling: 0, deferred: 0, deferredBytes: 0, skippedOnDrive: 0, bytes: 0 };
  const files = walk.files.filter((file) => file.type === "file").sort((a, b) => a.mtimeMs - b.mtimeMs || (a.rel < b.rel ? -1 : 1));
  for (const file of files) {
    const key = mirrorKey(set.name, file.rel);
    if (ledger[key]?.sourceStamp === sourceStamp(file)) {
      if (existsOnDrive(key)) {
        plan.upToDate += 1;
        continue;
      }
      plan.missingOnDrive = (plan.missingOnDrive ?? 0) + 1;
    }
    if (onDrive?.(file.rel, file.size)) {
      plan.skippedOnDrive += 1;
      continue;
    }
    if (now - file.mtimeMs < settleHours * 60 * 60 * 1000) {
      plan.settling += 1;
      continue;
    }
    const firstAndAllowed = plan.todo.length === 0 && oversizedAllowed;
    if (plan.bytes + file.size > budgetBytes && !firstAndAllowed) {
      plan.deferred += 1;
      plan.deferredBytes += file.size;
      continue;
    }
    plan.todo.push({ ...file, key });
    plan.bytes += file.size;
  }
  return plan;
}

function ancestorsReal(root, rel) {
  const parts = rel.split("/");
  for (let i = 1; i < parts.length; i += 1) {
    try {
      if (!fs.lstatSync(path.join(root, ...parts.slice(0, i))).isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Copy one file to Drive and prove it: write a temp file beside the target,
 * re-check the source, rename into place, read the Drive copy back and
 * compare SHA-256, then write the ledger row. Returns { copied, changed,
 * adopted, bytes }.
 *
 * If a Drive copy of the same size already exists with no ledger row (a lost
 * ledger), it is hashed and adopted instead of copied again.
 */
export async function copyMirrorFile(home, file, { offsiteDir, ledgerPath, now = Date.now(), signal, readFile } = {}) {
  const source = path.join(home, file.rel);
  const target = path.join(offsiteDir, file.key);
  if (!ancestorsReal(home, file.rel)) return { changed: true };
  let before;
  try {
    before = fs.lstatSync(source);
  } catch {
    return { changed: true };
  }
  if (!before.isFile() || sourceStamp(before) !== sourceStamp(file)) return { changed: true };

  const writeRow = (stat, sha256) => {
    saveLedgerAtomic(ledgerPath, {
      [file.key]: makeLedgerRow({
        name: file.key,
        size: stat.size,
        sha256,
        mtime: stat.mtime,
        mtimeMs: stat.mtimeMs,
        verifiedAt: new Date(now),
        sourceStamp: sourceStamp(before),
      }),
    });
  };

  if (fs.existsSync(target) && fs.statSync(target).size === file.size) {
    const sourceSha = fileDigest(source);
    if (fileDigest(target, readFile) === sourceSha && sourceStamp(fs.lstatSync(source)) === sourceStamp(before)) {
      writeRow(fs.statSync(target), sourceSha);
      return { adopted: true, bytes: 0 };
    }
  }

  const handle = await openNoFollow(source, before);
  if (!handle) return { changed: true };
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.tmp-${process.pid}`;
  const hash = createHash("sha256");
  let bytes = 0;
  const tap = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      bytes += chunk.length;
      callback(null, chunk);
    },
  });
  try {
    const stream = file.size > 0
      ? handle.createReadStream({ start: 0, end: file.size - 1, highWaterMark: 1024 * 1024, autoClose: false })
      : Readable.from([]);
    await pipeline([stream, tap, fs.createWriteStream(temp, { mode: 0o600 })], signal ? { signal } : {});
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  } finally {
    await handle.close().catch(() => {});
  }
  let after;
  try {
    after = fs.lstatSync(source);
  } catch {
    after = null;
  }
  const sha256 = hash.digest("hex");
  if (!after || sourceStamp(after) !== sourceStamp(before) || bytes !== file.size) {
    fs.rmSync(temp, { force: true });
    return { changed: true };
  }
  // A genuine read of the new Drive copy BEFORE it replaces the previous one,
  // so a bad copy never displaces a proven one (Section 5 review).
  let readBack;
  try {
    readBack = fileDigest(temp, readFile);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
  if (readBack !== sha256) {
    fs.rmSync(temp, { force: true });
    throw Object.assign(new Error("a mirror copy did not read back correctly"), { code: "MIRROR_MISMATCH" });
  }
  fs.renameSync(temp, target);
  writeRow(fs.statSync(target), sha256);
  return { copied: true, bytes };
}
