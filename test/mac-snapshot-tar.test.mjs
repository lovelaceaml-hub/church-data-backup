import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";

// Must come before any scripts/ import; see test/_isolate.mjs for why.
import { TEST_ROOT } from "./_isolate.mjs";

// A private temp folder, so counting this file's SQLite temp copies is not
// disturbed by other test files running at the same time.
process.env.TMPDIR = fs.mkdtempSync(path.join(TEST_ROOT, "tmpdir-"));

import { decryptFrom } from "../scripts/lib.mjs";
import { walkSet } from "../scripts/mac-walk.mjs";
import {
  checkSnapshot,
  decryptManifest,
  manifestNameFor,
  parseSnapshotName,
  shouldWrite,
  snapshotGroupKey,
  snapshotName,
  snapshotStamp,
  tarStream,
  writeTarSnapshot,
} from "../scripts/mac-snapshot.mjs";

const PASS = "test-passphrase-not-a-secret";

function scratch(label) {
  return fs.mkdtempSync(path.join(TEST_ROOT, `${label}-`));
}

function write(root, rel, content = "x") {
  fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
}

const setOf = (fields) => ({
  name: "demo-set",
  kind: "tar",
  destination: "personal",
  sensitivity: "personal",
  compress: true,
  sources: ["src"],
  exclude: [],
  ...fields,
});

function extract(encFile, gz, into) {
  const plain = decryptFrom(encFile, PASS);
  const tar = path.join(path.dirname(into), `${path.basename(into)}.tar`);
  fs.writeFileSync(tar, gz ? zlib.gunzipSync(plain) : plain);
  fs.mkdirSync(into, { recursive: true });
  execFileSync("/usr/bin/tar", ["-x", "-f", tar, "-C", into]);
  fs.rmSync(tar);
}

/** Every path under root with its type, content hash or link target. */
function tree(root) {
  const out = {};
  const walk = (rel) => {
    const abs = path.join(root, rel);
    const stat = fs.lstatSync(abs);
    // APFS is normalization-insensitive and bsdtar extracts names decomposed
    // (NFD), so names are compared in one normal form.
    const key = rel.normalize("NFC");
    if (stat.isSymbolicLink()) out[key] = `link:${fs.readlinkSync(abs)}`;
    else if (stat.isDirectory()) {
      const names = fs.readdirSync(abs).sort();
      if (!names.length) out[key] = "empty-dir";
      for (const name of names) walk(rel ? `${rel}/${name}` : name);
    } else out[key] = crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
  };
  walk("");
  return out;
}

test("snapshot names carry the second, parse back, and never collide with church names", () => {
  const stamp = snapshotStamp(new Date(Date.UTC(2026, 9, 2, 11, 30, 45)));
  assert.equal(stamp, "20261002T113045Z");
  const name = snapshotName({ stamp, set: "ai-chat-history", partition: "2026-09", ext: "tar.gz" });
  assert.equal(name, "mac-20261002T113045Z-ai-chat-history.m2026-09.tar.gz.enc");
  assert.deepEqual({ ...parseSnapshotName(name), date: undefined }, { stamp, date: undefined, set: "ai-chat-history", partition: "2026-09", ext: "tar.gz", data: true });
  assert.equal(manifestNameFor(name), "mac-20261002T113045Z-ai-chat-history.m2026-09.manifest.json.enc");
  assert.equal(snapshotGroupKey(name), "ai-chat-history.m2026-09");
  assert.equal(snapshotGroupKey(manifestNameFor(name)), "ai-chat-history.m2026-09");
  for (const stranger of ["daily-2026-10-02-lv-zion-duties.json.enc", "weekly-2026-W39-personal-plaud.sqlite.enc", "mac-notes.txt", "mirror-x.enc"]) {
    assert.equal(parseSnapshotName(stranger), null, stranger);
  }
});

test("a tar snapshot round-trips byte for byte through decrypt and bsdtar, with awkward names", async () => {
  const home = scratch("tar-home");
  const long = `${"deep-folder-name/".repeat(9)}${"f".repeat(40)}.txt`;
  assert.ok(long.length >= 190);
  write(home, "src/plain.txt", "hello\n");
  write(home, "src/with space/it's here.md", "apostrophe and space\n");
  write(home, "src/ünïcödé/日本語.txt", "unicode\n");
  write(home, `src/${long}`, "long path\n");
  write(home, "src/empty.txt", "");
  fs.mkdirSync(path.join(home, "src/empty-folder"), { recursive: true });
  write(home, "src/bin.dat", crypto.randomBytes(3 * 1024 * 1024 + 11));
  fs.symlinkSync("plain.txt", path.join(home, "src/link-to-plain"));
  fs.symlinkSync("../outside/does-not-exist", path.join(home, "src/dangling"));

  const set = setOf({});
  const walk = walkSet(set, { home });
  const outDir = scratch("tar-out");
  const stamp = snapshotStamp();
  const result = await writeTarSnapshot(set, walk, { home, outDir, stamp, pass: PASS });
  assert.equal(result.ok, true);
  assert.deepEqual(fs.readdirSync(outDir).sort(), [path.basename(result.file), path.basename(result.manifestFile)].sort());
  for (const name of fs.readdirSync(outDir)) assert.match(name, /\.enc$/);

  const check = await checkSnapshot(result.file, result.manifestFile, PASS);
  assert.equal(check.ok, true, check.reason);

  const restored = scratch("tar-restored");
  extract(result.file, true, restored);
  assert.deepEqual(tree(path.join(restored, "src")), tree(path.join(home, "src")));

  await assert.rejects(writeTarSnapshot(set, walk, { home, outDir, stamp, pass: PASS }), (error) => error.code === "SNAPSHOT_EXISTS");
});

test("an uncompressed tar snapshot checks out too, and a tampered one fails the check", async () => {
  const home = scratch("tar-plain");
  write(home, "src/a.txt", "a");
  const set = setOf({ compress: false });
  const outDir = scratch("tar-plain-out");
  const result = await writeTarSnapshot(set, walkSet(set, { home }), { home, outDir, stamp: snapshotStamp(), pass: PASS });
  assert.equal((await checkSnapshot(result.file, result.manifestFile, PASS)).ok, true);

  const bytes = fs.readFileSync(result.file);
  bytes[bytes.length - 40] ^= 0xff;
  fs.writeFileSync(result.file, bytes);
  assert.equal((await checkSnapshot(result.file, result.manifestFile, PASS)).ok, false);
  assert.equal((await checkSnapshot(result.file, result.manifestFile, "wrong")).ok, false);
});

test("no plaintext file appears anywhere in the test root while a tar snapshot is written", async () => {
  const home = scratch("poll-home");
  const marker = "PLAINTEXT-MARKER-TAR";
  for (let i = 0; i < 40; i += 1) write(home, `src/f${i}.txt`, `${marker}\n${"y".repeat(200_000)}`);
  const set = setOf({ compress: false });
  const walk = walkSet(set, { home });
  const outDir = scratch("poll-out");
  let seenPlain = false;
  const poll = setInterval(() => {
    for (const name of fs.readdirSync(outDir)) {
      try {
        if (fs.readFileSync(path.join(outDir, name)).includes(marker)) seenPlain = true;
      } catch {
        // renamed mid-poll
      }
    }
  }, 2);
  try {
    await writeTarSnapshot(set, walk, { home, outDir, stamp: snapshotStamp(), pass: PASS });
  } finally {
    clearInterval(poll);
  }
  assert.equal(seenPlain, false);
  for (const name of fs.readdirSync(outDir)) assert.match(name, /\.enc$/);
});

test("a file that grows and one that shrinks mid-read are re-read, counted, and restored at their final state", async () => {
  const home = scratch("change-home");
  write(home, "src/grows.log.txt", Buffer.alloc(4 * 1024 * 1024, 0x61));
  write(home, "src/shrinks.json", Buffer.alloc(4 * 1024 * 1024, 0x62));
  write(home, "src/steady.txt", "steady");
  const items = walkSet(setOf({}), { home }).files;
  const stats = {};
  const chunks = [];
  let bytes = 0;
  let grew = false;
  let shrank = false;
  for await (const chunk of tarStream(items, { home, stats })) {
    chunks.push(chunk);
    bytes += chunk.length;
    // Each file is changed while its own bytes are being read.
    if (!grew && bytes > 2 * 1024 * 1024) {
      grew = true;
      fs.appendFileSync(path.join(home, "src/grows.log.txt"), "more lines\n".repeat(1000));
    }
    if (!shrank && bytes > 6 * 1024 * 1024) {
      shrank = true;
      fs.writeFileSync(path.join(home, "src/shrinks.json"), "{\"short\":true}");
    }
  }
  assert.ok(stats.changedDuringRead.includes("src/grows.log.txt"));
  assert.ok(stats.changedDuringRead.includes("src/shrinks.json"));
  assert.deepEqual(stats.unstable, []);

  const tarFile = path.join(scratch("change-tar"), "a.tar");
  fs.writeFileSync(tarFile, Buffer.concat(chunks));
  const listed = execFileSync("/usr/bin/tar", ["-t", "-f", tarFile], { encoding: "utf8" }).trim().split("\n");
  assert.equal(listed.length, stats.tarEntries);
  const out = scratch("change-out");
  execFileSync("/usr/bin/tar", ["-x", "-f", tarFile, "-C", out]);
  for (const rel of ["src/grows.log.txt", "src/shrinks.json", "src/steady.txt"]) {
    assert.ok(fs.readFileSync(path.join(out, rel)).equals(fs.readFileSync(path.join(home, rel))), `${rel} restores at its final content`);
  }
});

test("a file that keeps changing on every read is listed as unstable and the snapshot is degraded", async () => {
  const home = scratch("unstable-home");
  write(home, "src/busy.txt", Buffer.alloc(2 * 1024 * 1024, 0x63));
  const items = walkSet(setOf({}), { home }).files;
  const stats = {};
  let reads = 0;
  for await (const chunk of tarStream(items, { home, stats })) {
    if (chunk.length >= 1024 * 1024) {
      reads += 1;
      fs.appendFileSync(path.join(home, "src/busy.txt"), "x");
    }
  }
  assert.ok(reads >= 4);
  assert.deepEqual(stats.unstable, ["src/busy.txt"]);
});

test("a file that vanishes before it is read is listed as vanished and the archive stays valid", async () => {
  const home = scratch("vanish-home");
  write(home, "src/a.txt", "a");
  write(home, "src/gone.txt", "soon gone");
  const items = walkSet(setOf({}), { home }).files;
  fs.rmSync(path.join(home, "src/gone.txt"));
  const stats = {};
  const chunks = [];
  for await (const chunk of tarStream(items, { home, stats })) chunks.push(chunk);
  assert.deepEqual(stats.vanished, ["src/gone.txt"]);
  const tarFile = path.join(scratch("vanish-tar"), "a.tar");
  fs.writeFileSync(tarFile, Buffer.concat(chunks));
  assert.deepEqual(execFileSync("/usr/bin/tar", ["-t", "-f", tarFile], { encoding: "utf8" }).trim().split("\n"), ["src/a.txt"]);
});

test("a database inside a tar set is snapshotted, not copied raw, and its temp copy is gone afterwards", async () => {
  const home = scratch("db-in-tar");
  write(home, "src/notes.txt", "notes");
  const db = path.join(home, "src/app.db");
  execFileSync("/usr/bin/sqlite3", [db, "PRAGMA journal_mode=WAL; CREATE TABLE t(a); INSERT INTO t VALUES (1),(2),(3);"]);
  const set = setOf({});
  const walk = walkSet(set, { home });
  assert.deepEqual(walk.sqliteDbs, ["src/app.db"]);
  const tmpBefore = fs.readdirSync(process.env.TMPDIR).filter((name) => name.startsWith("mac-sqlite-")).length;
  const outDir = scratch("db-in-tar-out");
  const result = await writeTarSnapshot(set, walk, { home, outDir, stamp: snapshotStamp(), pass: PASS });
  assert.equal(fs.readdirSync(process.env.TMPDIR).filter((name) => name.startsWith("mac-sqlite-")).length, tmpBefore);
  assert.deepEqual(result.manifest.sqlite.map((item) => [item.rel, item.rows, item.integrityOk]), [["src/app.db", 3, true]]);
  const restored = scratch("db-in-tar-restored");
  extract(result.file, true, restored);
  assert.equal(execFileSync("/usr/bin/sqlite3", [path.join(restored, "src/app.db"), "SELECT count(*) FROM t;"], { encoding: "utf8" }).trim(), "3");
  assert.equal((await checkSnapshot(result.file, result.manifestFile, PASS)).ok, true);
});

test("the manifest records entries, counts and the plaintext hash", async () => {
  const home = scratch("manifest-home");
  write(home, "src/a.txt", "a");
  write(home, "src/b.txt", "bb");
  const set = setOf({});
  const walk = walkSet(set, { home });
  const result = await writeTarSnapshot(set, walk, { home, outDir: scratch("manifest-out"), stamp: snapshotStamp(), pass: PASS });
  const manifest = await decryptManifest(result.manifestFile, PASS);
  assert.equal(manifest.kind, "mac-tar");
  assert.equal(manifest.set, "demo-set");
  assert.deepEqual(manifest.entries.map((entry) => [entry[0], entry[1]]), [["src/a.txt", 1], ["src/b.txt", 2]]);
  assert.equal(manifest.tarEntries, 2);
  assert.match(manifest.plaintextSha256, /^[0-9a-f]{64}$/);
});

test("an unchanged fingerprint writes nothing; touching one file makes the set due again", () => {
  const home = scratch("due-home");
  write(home, "src/a.txt", "a");
  const set = setOf({});
  const first = walkSet(set, { home }).fingerprint;
  const state = { sets: { "demo-set": { fingerprint: first, writtenAt: new Date().toISOString() } } };
  assert.equal(shouldWrite(state, set, null, walkSet(set, { home }).fingerprint), false);
  const later = new Date(Date.now() + 30_000);
  fs.utimesSync(path.join(home, "src/a.txt"), later, later);
  assert.equal(shouldWrite(state, set, null, walkSet(set, { home }).fingerprint), true);
  assert.equal(shouldWrite({ sets: {} }, set, "2026-09", first), true);
});

// ---- Section 3 review fixes

test("a file that changes and then vanishes before its re-read is reported torn, never as backed up", async () => {
  const home = scratch("torn-home");
  write(home, "src/a-first.bin", Buffer.alloc(3 * 1024 * 1024, 0x61));
  write(home, "src/b-steady.txt", "steady");
  const items = walkSet(setOf({}), { home }).files;
  const stats = {};
  let bytes = 0;
  let done = false;
  for await (const chunk of tarStream(items, { home, stats })) {
    bytes += chunk.length;
    if (!done && bytes > 1024 * 1024) {
      done = true;
      fs.writeFileSync(path.join(home, "src/a-first.bin"), "short");
    }
    if (done && bytes > 3 * 1024 * 1024 && fs.existsSync(path.join(home, "src/a-first.bin"))) {
      fs.rmSync(path.join(home, "src/a-first.bin"));
    }
  }
  assert.deepEqual(stats.torn, ["src/a-first.bin"]);
});

test("the tar writer never follows a file that became a symlink, nor reads a swapped file", async () => {
  const { openNoFollow } = await import("../scripts/mac-snapshot.mjs");
  const home = scratch("swap-home");
  write(home, "outside-secret.txt", "must never be archived");
  write(home, "src/a.txt", "a");
  const declared = fs.lstatSync(path.join(home, "src/a.txt"));
  fs.rmSync(path.join(home, "src/a.txt"));
  fs.symlinkSync(path.join(home, "outside-secret.txt"), path.join(home, "src/a.txt"));
  assert.equal(await openNoFollow(path.join(home, "src/a.txt"), declared), null, "a symlink is not opened");
  fs.rmSync(path.join(home, "src/a.txt"));
  write(home, "src/a.txt", "a replacement file");
  assert.equal(await openNoFollow(path.join(home, "src/a.txt"), declared), null, "a different inode is not read");
  const fresh = fs.lstatSync(path.join(home, "src/a.txt"));
  const handle = await openNoFollow(path.join(home, "src/a.txt"), fresh);
  assert.ok(handle);
  await handle.close();
});

test("a file name with a newline still checks out (entries are counted from the headers)", async () => {
  const home = scratch("newline-home");
  write(home, "src/two\nlines.txt", "odd name");
  write(home, "src/plain.txt", "plain");
  const set = setOf({});
  const result = await writeTarSnapshot(set, walkSet(set, { home }), { home, outDir: scratch("newline-out"), stamp: snapshotStamp(), pass: PASS });
  const check = await checkSnapshot(result.file, result.manifestFile, PASS);
  assert.equal(check.ok, true, check.reason);
});

test("checkSnapshot opens every database embedded in a tar and compares it with the manifest", async () => {
  const { encryptTo } = await import("../scripts/lib.mjs");
  const home = scratch("embedded-home");
  execFileSync("/usr/bin/sqlite3", [path.join(home, "app.db"), "CREATE TABLE t(a); INSERT INTO t VALUES (1),(2);"]);
  fs.mkdirSync(path.join(home, "src"));
  fs.renameSync(path.join(home, "app.db"), path.join(home, "src/app.db"));
  const set = setOf({});
  const outDir = scratch("embedded-out");
  const result = await writeTarSnapshot(set, walkSet(set, { home }), { home, outDir, stamp: snapshotStamp(), pass: PASS });
  assert.equal((await checkSnapshot(result.file, result.manifestFile, PASS)).ok, true);
  const forged = { ...result.manifest, sqlite: [{ ...result.manifest.sqlite[0], tables: { t: 99 } }] };
  fs.rmSync(result.manifestFile);
  encryptTo(result.manifestFile, Buffer.from(JSON.stringify(forged)), PASS);
  const check = await checkSnapshot(result.file, result.manifestFile, PASS);
  assert.equal(check.ok, false);
  assert.match(check.reason, /row counts/);
});
