import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

// Must come before any scripts/ import; see test/_isolate.mjs for why.
import { TEST_ROOT } from "./_isolate.mjs";

import { walkSet } from "../scripts/mac-walk.mjs";
import {
  emptyMirrorState,
  mirrorNameKey,
  parseMirrorName,
  planMirror,
  readMirrorIndex,
  rebuildFromIndex,
  recordMirrorWrite,
  restoreMirrorObject,
  supersededForRemoval,
  writeMirrorIndex,
  writeMirrorObject,
} from "../scripts/mac-mirror.mjs";
import { snapshotStamp } from "../scripts/mac-snapshot.mjs";

const PASS = "test-passphrase-not-a-secret";
const NAME_KEY = mirrorNameKey(PASS);
const DAY = 24 * 60 * 60 * 1000;
const set = { name: "media-libraries", kind: "mirror", destination: "personal", sensitivity: "personal", sources: ["media"], exclude: [], mirror: { settleHours: 24 } };

function scratch(label) {
  return fs.mkdtempSync(path.join(TEST_ROOT, `${label}-`));
}

function write(root, rel, content, ageDays = 3) {
  fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
  const when = new Date(Date.now() - ageDays * DAY);
  fs.utimesSync(path.join(root, rel), when, when);
}

/** One night: plan, write, record, index. */
async function night(home, outDir, state, { budgetBytes = 1e12, existingNames, stampDate = new Date(), now = Date.now() } = {}) {
  const walk = walkSet(set, { home });
  const plan = planMirror(set, walk, state, { nameKey: NAME_KEY, budgetBytes, now, existingNames: existingNames ?? new Set() });
  const written = [];
  for (const file of plan.adopted) recordMirrorWrite(state, file, null, now);
  for (const file of plan.todo) {
    const result = await writeMirrorObject(set, file, { home, outDir, pass: PASS });
    if (result.changed) continue;
    recordMirrorWrite(state, file, result, now);
    written.push(file.name);
  }
  const index = writeMirrorIndex(set, walk, state, { nameKey: NAME_KEY, outDir, stamp: snapshotStamp(stampDate), pass: PASS });
  return { plan, written, index, walk };
}

test("object names contain no part of any source file name", async () => {
  const home = scratch("names-home");
  const distinctive = ["Grandmother Zion Birthday PORTRAIT.png", "zzqx-concert-rehearsal-take7.mp4", "Lamb host voice.wav"];
  for (const name of distinctive) write(home, `media/${name}`, crypto.randomBytes(1000));
  const outDir = scratch("names-out");
  const { written } = await night(home, outDir, emptyMirrorState());
  assert.equal(written.length, 3);
  const fragments = distinctive.flatMap((name) => name.toLowerCase().split(/[^a-z0-9]+/)).filter((part) => part.length >= 3);
  for (const name of fs.readdirSync(outDir)) {
    for (const fragment of fragments) assert.ok(!name.toLowerCase().includes(fragment), `${name} leaks "${fragment}"`);
    assert.ok(parseMirrorName(name) || name.startsWith("mac-"), name);
  }
});

test("a second night re-encrypts nothing that has not changed", async () => {
  const home = scratch("again-home");
  write(home, "media/a.png", crypto.randomBytes(2000));
  write(home, "media/b.png", crypto.randomBytes(2000));
  const outDir = scratch("again-out");
  const state = emptyMirrorState();
  assert.equal((await night(home, outDir, state)).written.length, 2);
  const second = await night(home, outDir, state, { stampDate: new Date(Date.now() + 5000) });
  assert.equal(second.written.length, 0);
  assert.equal(second.plan.upToDate, 2);
});

test("a changed file gets a new version, and the old one is offered for removal only 60 days after the new one is proven", async () => {
  const home = scratch("version-home");
  write(home, "media/a.png", crypto.randomBytes(2000));
  const outDir = scratch("version-out");
  const state = emptyMirrorState();
  const first = await night(home, outDir, state);
  write(home, "media/a.png", crypto.randomBytes(2500), 2);
  const second = await night(home, outDir, state, { stampDate: new Date(Date.now() + 5000) });
  assert.equal(second.written.length, 1);
  assert.notEqual(second.written[0], first.written[0]);
  assert.deepEqual(state.superseded.map((item) => [item.name, item.replacement]), [[first.written[0], second.written[0]]]);

  const proven = (name) => name === second.written[0];
  const now = Date.now();
  assert.deepEqual(supersededForRemoval(state, proven, now + 59 * DAY), [], "not before 60 days");
  assert.deepEqual(supersededForRemoval(state, () => false, now + 61 * DAY), [], "not while the replacement is unproven");
  assert.deepEqual(supersededForRemoval(state, proven, now + 61 * DAY), [first.written[0]]);
});

test("deleting a source file never offers its object for removal", async () => {
  const home = scratch("delete-home");
  write(home, "media/a.png", crypto.randomBytes(2000));
  const outDir = scratch("delete-out");
  const state = emptyMirrorState();
  const first = await night(home, outDir, state);
  fs.rmSync(path.join(home, "media/a.png"));
  write(home, "media/other.png", crypto.randomBytes(10));
  await night(home, outDir, state, { stampDate: new Date(Date.now() + 5000) });
  assert.deepEqual(supersededForRemoval(state, () => true, Date.now() + 365 * DAY), []);
  assert.ok(fs.existsSync(path.join(outDir, first.written[0])));
});

test("the budget stops planning at the cap, but a single larger file may go first", () => {
  const home = scratch("budget-home");
  write(home, "media/1-small.png", Buffer.alloc(400), 10);
  write(home, "media/2-small.png", Buffer.alloc(400), 9);
  write(home, "media/3-small.png", Buffer.alloc(400), 8);
  const walk = walkSet(set, { home });
  const plan = planMirror(set, walk, emptyMirrorState(), { nameKey: NAME_KEY, budgetBytes: 1000, existingNames: new Set() });
  assert.equal(plan.todo.length, 2);
  assert.equal(plan.deferred, 1);
  assert.deepEqual(plan.todo.map((file) => file.rel), ["media/1-small.png", "media/2-small.png"], "oldest first");

  const bigHome = scratch("budget-big");
  write(bigHome, "media/huge.mov", Buffer.alloc(5000), 10);
  write(bigHome, "media/small.png", Buffer.alloc(100), 9);
  const big = planMirror(set, walkSet(set, { home: bigHome }), emptyMirrorState(), { nameKey: NAME_KEY, budgetBytes: 1000, existingNames: new Set() });
  assert.deepEqual(big.todo.map((file) => file.rel), ["media/huge.mov"], "a file over the whole budget goes alone, first");
  assert.equal(big.deferred, 1);
});

test("a file still being written waits for the settle time, and files already on Drive are skipped", () => {
  const home = scratch("settle-home");
  write(home, "media/fresh.png", Buffer.alloc(10), 0);
  write(home, "media/old.png", Buffer.alloc(10), 5);
  write(home, "media/on-drive.m4a", Buffer.alloc(10), 5);
  const plan = planMirror(set, walkSet(set, { home }), emptyMirrorState(), {
    nameKey: NAME_KEY,
    budgetBytes: 1e9,
    existingNames: new Set(),
    onDrive: (rel, size) => rel.endsWith("on-drive.m4a") && size === 10,
  });
  assert.deepEqual(plan.todo.map((file) => file.rel), ["media/old.png"]);
  assert.equal(plan.settling, 1);
  assert.equal(plan.skippedOnDrive, 1);
});

test("losing the local state re-uploads nothing: existing objects are adopted and hashes come back from the index", async () => {
  const home = scratch("lost-home");
  write(home, "media/a.png", crypto.randomBytes(3000));
  write(home, "media/b.png", crypto.randomBytes(3000));
  const outDir = scratch("lost-out");
  const state = emptyMirrorState();
  const first = await night(home, outDir, state);

  const fresh = emptyMirrorState();
  const existingNames = new Set(fs.readdirSync(outDir));
  await rebuildFromIndex(fresh, first.index, PASS, NAME_KEY, set.name);
  const again = await night(home, outDir, fresh, { existingNames, stampDate: new Date(Date.now() + 5000) });
  assert.equal(again.written.length, 0, "nothing re-encrypted");
  assert.deepEqual(Object.values(fresh.objects).map((object) => object.name).sort(), [...first.written].sort());
  assert.ok(Object.values(fresh.objects).every((object) => /^[0-9a-f]{64}$/.test(object.contentSha256)));

  const bare = emptyMirrorState();
  const adopted = await night(home, outDir, bare, { existingNames, stampDate: new Date(Date.now() + 10_000) });
  assert.equal(adopted.written.length, 0, "even without an index, deterministic names are adopted");
  assert.equal(adopted.plan.adopted.length, 2);
});

test("the index decrypts to the right map and one object restores the exact source bytes", async () => {
  const home = scratch("restore-home");
  const bytes = crypto.randomBytes(1_500_000);
  write(home, "media/deep/folder/clip.mp4", bytes);
  write(home, "media/empty.txt", Buffer.alloc(0));
  const outDir = scratch("restore-out");
  const state = emptyMirrorState();
  const { index } = await night(home, outDir, state);
  const map = await readMirrorIndex(index, PASS);
  assert.equal(map.kind, "mac-mirror-index");
  assert.deepEqual(Object.keys(map.entries).sort(), ["media/deep/folder/clip.mp4", "media/empty.txt"]);
  const entry = map.entries["media/deep/folder/clip.mp4"];
  assert.equal(entry.size, bytes.length);
  assert.equal(entry.contentSha256, crypto.createHash("sha256").update(bytes).digest("hex"));

  const restored = path.join(scratch("restore-target"), "clip.mp4");
  const result = await restoreMirrorObject(path.join(outDir, entry.object), PASS, restored, { expectedSha256: entry.contentSha256 });
  assert.equal(result.header.rel, "media/deep/folder/clip.mp4", "the object carries its own path");
  assert.equal(result.sha256, entry.contentSha256);
  assert.ok(fs.readFileSync(restored).equals(bytes));

  const empty = path.join(path.dirname(restored), "empty.txt");
  await restoreMirrorObject(path.join(outDir, map.entries["media/empty.txt"].object), PASS, empty);
  assert.equal(fs.statSync(empty).size, 0);
});

test("a file that changes while it is copied is discarded and retried another night", async () => {
  const home = scratch("race-home");
  write(home, "media/a.png", crypto.randomBytes(1000));
  const walk = walkSet(set, { home });
  const [file] = planMirror(set, walk, emptyMirrorState(), { nameKey: NAME_KEY, budgetBytes: 1e9, existingNames: new Set() }).todo;
  write(home, "media/a.png", crypto.randomBytes(1000), 1);
  const outDir = scratch("race-out");
  const result = await writeMirrorObject(set, file, { home, outDir, pass: PASS });
  assert.equal(result.changed, true);
  assert.deepEqual(fs.readdirSync(outDir), []);
});

// ---- Section 4 review fixes

test("a file that returns to an older version makes that object current again, never retired", async () => {
  const home = scratch("aba-home");
  const versionA = crypto.randomBytes(2000);
  write(home, "media/a.png", versionA, 4);
  const stamp = fs.statSync(path.join(home, "media/a.png"));
  const outDir = scratch("aba-out");
  const state = emptyMirrorState();
  const first = await night(home, outDir, state);
  write(home, "media/a.png", crypto.randomBytes(2000), 2);
  await night(home, outDir, state, { stampDate: new Date(Date.now() + 5000) });
  // Back to A: the same bytes and times (as a restore from Time Machine would leave it).
  fs.writeFileSync(path.join(home, "media/a.png"), versionA);
  fs.utimesSync(path.join(home, "media/a.png"), stamp.atime, stamp.mtime);
  const third = await night(home, outDir, state, { stampDate: new Date(Date.now() + 10_000), existingNames: new Set(fs.readdirSync(outDir)) });
  void third;
  const current = Object.values(state.objects).map((object) => object.name);
  const offered = supersededForRemoval(state, () => true, Date.now() + 365 * DAY);
  for (const name of current) assert.ok(!offered.includes(name), "a current object is never offered");
  void first;
});

test("a same-size change within the same second still gets a new object", async () => {
  const home = scratch("same-second");
  write(home, "media/a.png", Buffer.alloc(1000, 1), 3);
  const before = fs.statSync(path.join(home, "media/a.png"));
  const outDir = scratch("same-second-out");
  const state = emptyMirrorState();
  const first = await night(home, outDir, state);
  fs.writeFileSync(path.join(home, "media/a.png"), Buffer.alloc(1000, 2));
  fs.utimesSync(path.join(home, "media/a.png"), before.atime, before.mtime);
  const second = await night(home, outDir, state, { stampDate: new Date(Date.now() + 5000) });
  assert.equal(second.written.length, 1, "ctime changed, so the version changed");
  assert.notEqual(second.written[0], first.written[0]);
});

test("object names carry no size or date, and the naming key is slow to derive", () => {
  const nameA = parseMirrorName(`mirror-media-${"a".repeat(20)}-${"b".repeat(12)}.enc`);
  assert.ok(nameA);
  assert.equal(parseMirrorName("mirror-media-0123456789abcdef0123-1x2.enc"), null, "the old size-and-date form is gone");
  const started = Date.now();
  mirrorNameKey("another passphrase");
  assert.ok(Date.now() - started > 20, "PBKDF2, not a single hash");
});

test("a source swapped for a symlink is never read into an object", async () => {
  const home = scratch("swap-mirror");
  write(home, "outside.txt", "must never be mirrored");
  write(home, "media/a.png", crypto.randomBytes(500));
  const walk = walkSet(set, { home });
  const [file] = planMirror(set, walk, emptyMirrorState(), { nameKey: NAME_KEY, budgetBytes: 1e9, existingNames: new Set() }).todo;
  fs.rmSync(path.join(home, "media/a.png"));
  fs.symlinkSync(path.join(home, "outside.txt"), path.join(home, "media/a.png"));
  const outDir = scratch("swap-mirror-out");
  const result = await writeMirrorObject(set, file, { home, outDir, pass: PASS });
  assert.equal(result.changed, true);
  assert.deepEqual(fs.readdirSync(outDir), []);
});

test("a damaged object or a wrong hash fails the restore and leaves no plaintext behind", async () => {
  const home = scratch("damaged-home");
  write(home, "media/a.png", crypto.randomBytes(200_000));
  const outDir = scratch("damaged-out");
  const state = emptyMirrorState();
  const { index } = await night(home, outDir, state);
  const map = await readMirrorIndex(index, PASS);
  const entry = map.entries["media/a.png"];
  const objectFile = path.join(outDir, entry.object);
  const target = path.join(scratch("damaged-target"), "a.png");

  await assert.rejects(restoreMirrorObject(objectFile, PASS, target, { expectedSha256: "0".repeat(64) }), (error) => error.code === "BAD_MIRROR_OBJECT");
  assert.deepEqual(fs.readdirSync(path.dirname(target)), [], "no partial file is left");

  const bytes = fs.readFileSync(objectFile);
  bytes[bytes.length - 100] ^= 0xff;
  fs.writeFileSync(objectFile, bytes);
  await assert.rejects(restoreMirrorObject(objectFile, PASS, target, { expectedSha256: entry.contentSha256 }));
  assert.deepEqual(fs.readdirSync(path.dirname(target)), []);
});

test("planning without the list of existing names is refused", () => {
  const home = scratch("names-required");
  write(home, "media/a.png", "x");
  assert.throws(() => planMirror(set, walkSet(set, { home }), emptyMirrorState(), { nameKey: NAME_KEY, budgetBytes: 1e9 }), /existingNames/);
});

test("an adopted object of a different version does not inherit the old hash", () => {
  const state = emptyMirrorState();
  recordMirrorWrite(state, { key: "k", name: "mirror-media-kkkkkkkkkkkkkkkkkkkk-aaaaaaaaaaaa.enc", ver: "aaaaaaaaaaaa", size: 1 }, { contentSha256: "1".repeat(64) });
  recordMirrorWrite(state, { key: "k", name: "mirror-media-kkkkkkkkkkkkkkkkkkkk-bbbbbbbbbbbb.enc", ver: "bbbbbbbbbbbb", size: 2 }, null);
  assert.equal(state.objects.k.contentSha256, null);
});
