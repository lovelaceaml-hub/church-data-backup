/**
 * Mirror sets (plan D3): big, rarely changing media, each file encrypted once
 * into its own object, so a new picture uploads one object rather than a new
 * copy of the whole library.
 *
 *   object  mirror-<set>-<hmac20>-<ver>.enc
 *           hmac20: first 20 hex of HMAC-SHA256(key, set + NUL + path), the key
 *           derived from the backup passphrase plus a fixed label, so the name
 *           says nothing about the file;
 *           ver: base36 of the size, "x", base36 of the mtime in seconds.
 *   content a header line "MACMIRROR1 <json {rel,size,mtimeMs}>\n", then the
 *           file's bytes (Lane 0 finding 11: each object knows its own path,
 *           so a lost index cannot orphan it).
 *   index   mac-<stamp>-<set>.index.json.enc, the encrypted map of every path
 *           to its object, sizes and hashes. Indexes are never pruned.
 *
 * Deleting a source file never deletes its object. An older version is
 * offered for removal only 60 days after the newer version is verified and
 * uploaded. The local state file holds hashed keys only, never paths.
 */
import { createHash, createHmac } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { decryptStream, encryptStreamTo, encryptTo } from "./lib.mjs";
import { snapshotName } from "./mac-snapshot.mjs";

export const MIRROR_HEADER = "MACMIRROR1 ";
const DAY_MS = 24 * 60 * 60 * 1000;
export const SUPERSEDED_GRACE_MS = 60 * DAY_MS;

const MIRROR_NAME = /^mirror-([a-z0-9]+(?:-[a-z0-9]+)*)-([0-9a-f]{20})-([0-9a-z]+x[0-9a-z]+)\.enc$/;

export function parseMirrorName(name) {
  const m = MIRROR_NAME.exec(name);
  return m ? { set: m[1], key: m[2], ver: m[3] } : null;
}

/** The naming key: derived from the passphrase, never stored. */
export function mirrorNameKey(pass) {
  return createHash("sha256").update(`${pass}\0mac-data-backup mirror object names v1`).digest();
}

export function mirrorKey(nameKey, setName, rel) {
  return createHmac("sha256", nameKey).update(`${setName}\0${rel}`).digest("hex").slice(0, 20);
}

export function mirrorVersion(size, mtimeMs) {
  return `${Number(size).toString(36)}x${Math.floor(mtimeMs / 1000).toString(36)}`;
}

export function mirrorObjectName(setName, key, ver) {
  return `mirror-${setName}-${key}-${ver}.enc`;
}

// ------------------------------------------------------------------- state

export function emptyMirrorState() {
  return { version: 1, objects: {}, superseded: [] };
}

export function loadMirrorState(file) {
  try {
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    if (state && typeof state === "object" && state.objects) return { superseded: [], ...state };
  } catch {
    // missing or damaged: rebuilt from object names and the newest index
  }
  return emptyMirrorState();
}

export function saveMirrorState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// ---------------------------------------------------------------- planning

/**
 * Which files to encrypt tonight, oldest first:
 *   - not yet mirrored at their current version (state, or an object of that
 *     exact deterministic name already on disk, Drive or the ledger, which is
 *     how a lost state file avoids re-uploading everything);
 *   - unchanged for at least settleHours (a file still being written waits);
 *   - not already on Drive elsewhere (onDrive(rel, size), stat only);
 *   - within budgetBytes, except that the first file of a night may be larger
 *     than the whole budget on its own.
 */
export function planMirror(set, walk, state, { nameKey, budgetBytes, now = Date.now(), settleHours = set.mirror?.settleHours ?? 24, onDrive, existingNames = new Set() }) {
  const plan = { todo: [], adopted: [], settling: 0, deferred: 0, skippedOnDrive: 0, bytes: 0, upToDate: 0 };
  const files = walk.files.filter((file) => file.type === "file").sort((a, b) => a.mtimeMs - b.mtimeMs || (a.rel < b.rel ? -1 : 1));
  for (const file of files) {
    const key = mirrorKey(nameKey, set.name, file.rel);
    const ver = mirrorVersion(file.size, file.mtimeMs);
    const name = mirrorObjectName(set.name, key, ver);
    if (state.objects[key]?.ver === ver) {
      plan.upToDate += 1;
      continue;
    }
    if (existingNames.has(name)) {
      plan.adopted.push({ ...file, key, ver, name });
      continue;
    }
    if (onDrive?.(file.rel, file.size)) {
      plan.skippedOnDrive += 1;
      continue;
    }
    if (now - file.mtimeMs < settleHours * 60 * 60 * 1000) {
      plan.settling += 1;
      continue;
    }
    if (plan.todo.length > 0 && plan.bytes + file.size > budgetBytes) {
      plan.deferred += 1;
      continue;
    }
    plan.todo.push({ ...file, key, ver, name });
    plan.bytes += file.size;
  }
  return plan;
}

// ----------------------------------------------------------------- writing

/**
 * Encrypt one source file into its object. The file is re-checked afterwards;
 * if it changed during the copy, the object is discarded ({ changed: true })
 * and the file is retried on a later night.
 */
export async function writeMirrorObject(set, file, { home, outDir, pass, signal }) {
  const target = path.join(outDir, file.name);
  if (fs.existsSync(target)) throw Object.assign(new Error("mirror object already exists"), { code: "SNAPSHOT_EXISTS" });
  const abs = path.join(home, file.rel);
  const before = fs.lstatSync(abs);
  if (!before.isFile() || before.size !== file.size || before.mtimeMs !== file.mtimeMs) return { changed: true };

  const header = Buffer.from(`${MIRROR_HEADER}${JSON.stringify({ rel: file.rel, size: file.size, mtimeMs: file.mtimeMs })}\n`, "utf8");
  const content = createHash("sha256");
  let contentBytes = 0;
  const tap = new Transform({
    transform(chunk, _encoding, callback) {
      content.update(chunk);
      contentBytes += chunk.length;
      callback(null, chunk);
    },
  });
  async function* source() {
    yield header;
    const stream = fs.createReadStream(abs, { end: Math.max(0, file.size - 1), highWaterMark: 1024 * 1024 });
    if (file.size === 0) {
      stream.destroy();
      return;
    }
    for await (const chunk of stream.pipe(tap)) yield chunk;
  }
  const result = await encryptStreamTo(target, Readable.from(source()), pass, { signal });
  let after;
  try {
    after = fs.lstatSync(abs);
  } catch {
    after = null;
  }
  if (!after || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || contentBytes !== file.size) {
    fs.rmSync(target, { force: true });
    return { changed: true };
  }
  return { changed: false, file: target, contentSha256: content.digest("hex"), objectSha256: result.plaintextSha256, encryptedBytes: result.encryptedBytes };
}

/**
 * Record tonight's writes in the state. A path that already had an object at
 * another version marks that older object superseded (by name, with the
 * replacement), so it can be retired 60 days after the replacement is proven.
 */
export function recordMirrorWrite(state, file, written, now = Date.now()) {
  const prior = state.objects[file.key];
  if (prior && prior.name !== file.name) {
    state.superseded.push({ name: prior.name, replacement: file.name, supersededAt: new Date(now).toISOString() });
  }
  state.objects[file.key] = {
    name: file.name,
    ver: file.ver,
    size: file.size,
    contentSha256: written?.contentSha256 ?? prior?.contentSha256 ?? null,
    firstSeen: prior?.firstSeen ?? new Date(now).toISOString(),
  };
}

/**
 * The encrypted index: path -> object for every file in tonight's walk, plus
 * the superseded objects still kept. Returns the file written.
 */
export function writeMirrorIndex(set, walk, state, { nameKey, outDir, stamp, pass }) {
  const entries = {};
  for (const file of walk.files.filter((item) => item.type === "file")) {
    const key = mirrorKey(nameKey, set.name, file.rel);
    const object = state.objects[key];
    if (!object) continue;
    entries[file.rel] = {
      size: file.size,
      mtimeMs: file.mtimeMs,
      object: object.name,
      contentSha256: object.contentSha256,
      firstSeen: object.firstSeen,
      current: object.ver === mirrorVersion(file.size, file.mtimeMs),
    };
  }
  const index = {
    kind: "mac-mirror-index",
    version: 1,
    set: set.name,
    takenAt: new Date().toISOString(),
    entries,
    superseded: state.superseded,
  };
  const file = path.join(outDir, snapshotName({ stamp, set: set.name, ext: "index.json" }));
  if (fs.existsSync(file)) throw Object.assign(new Error("index already exists"), { code: "SNAPSHOT_EXISTS" });
  encryptTo(file, Buffer.from(JSON.stringify(index), "utf8"), pass);
  return file;
}

export async function readMirrorIndex(file, pass) {
  const { stream, done } = decryptStream(file, pass);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  await done;
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * Decrypt one object to `outFile` (a rehearsal folder). Returns its header and
 * the SHA-256 of the restored bytes, without ever holding the file in memory.
 */
export async function restoreMirrorObject(objectFile, pass, outFile) {
  const { stream, done } = decryptStream(objectFile, pass);
  let header = null;
  let pending = Buffer.alloc(0);
  const hash = createHash("sha256");
  const strip = new Transform({
    transform(chunk, _encoding, callback) {
      if (header) {
        hash.update(chunk);
        callback(null, chunk);
        return;
      }
      pending = Buffer.concat([pending, chunk]);
      const newline = pending.indexOf(0x0a);
      if (newline < 0) {
        if (pending.length > 64 * 1024) callback(Object.assign(new Error("mirror header missing"), { code: "BAD_MIRROR_OBJECT" }));
        else callback();
        return;
      }
      const line = pending.subarray(0, newline).toString("utf8");
      if (!line.startsWith(MIRROR_HEADER)) {
        callback(Object.assign(new Error("mirror header missing"), { code: "BAD_MIRROR_OBJECT" }));
        return;
      }
      header = JSON.parse(line.slice(MIRROR_HEADER.length));
      const rest = pending.subarray(newline + 1);
      hash.update(rest);
      callback(null, rest);
    },
  });
  await pipeline(stream, strip, fs.createWriteStream(outFile, { mode: 0o600 }));
  await done;
  return { header, sha256: hash.digest("hex") };
}

/**
 * Superseded objects that may now be removed from Drive: superseded more than
 * 60 days ago AND whose replacement has a ledger row from a genuine read AND
 * is uploaded. An object is never offered because its source file was
 * deleted (deletion never creates a superseded entry).
 */
export function supersededForRemoval(state, ledger, isUploaded, now = Date.now()) {
  return state.superseded
    .filter((item) => now - Date.parse(item.supersededAt) > SUPERSEDED_GRACE_MS)
    .filter((item) => Boolean(ledger[item.replacement]) && isUploaded(item.replacement) === true)
    .map((item) => item.name);
}

/**
 * Rebuild a lost state file: every object name found locally, on Drive or in
 * the ledger is adopted for the current version of its path (planMirror does
 * this through `existingNames`), and hashes come from the newest index.
 */
export async function rebuildFromIndex(state, indexFile, pass, nameKey, setName) {
  const index = await readMirrorIndex(indexFile, pass);
  for (const [rel, entry] of Object.entries(index.entries ?? {})) {
    const key = mirrorKey(nameKey, setName, rel);
    const parsed = parseMirrorName(entry.object);
    if (!parsed || parsed.key !== key) continue;
    state.objects[key] ??= {
      name: entry.object,
      ver: parsed.ver,
      size: entry.size,
      contentSha256: entry.contentSha256,
      firstSeen: entry.firstSeen,
    };
  }
  for (const item of index.superseded ?? []) {
    if (!state.superseded.some((known) => known.name === item.name)) state.superseded.push(item);
  }
  return state;
}
