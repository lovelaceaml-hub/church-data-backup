import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

// Must come before any scripts/ import; see test/_isolate.mjs for why.
import { TEST_ROOT } from "./_isolate.mjs";

import { loadLedger } from "../scripts/lib.mjs";
import { walkSet } from "../scripts/mac-walk.mjs";
import { copyMirrorFile, mirrorKey, mirrorRelOf, mirrorSetOf, planMirror } from "../scripts/mac-mirror.mjs";

const DAY = 24 * 60 * 60 * 1000;
const set = { name: "media-libraries", kind: "mirror", destination: "personal", sensitivity: "personal", sources: ["Pictures", ".codex/generated_images"], exclude: [], mirror: { settleHours: 24 } };

function scratch(label) {
  return fs.mkdtempSync(path.join(TEST_ROOT, `${label}-`));
}

function write(root, rel, content, ageDays = 3) {
  fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
  const when = new Date(Date.now() - ageDays * DAY);
  fs.utimesSync(path.join(root, rel), when, when);
}

function fixture(label) {
  const home = scratch(`${label}-home`);
  const drive = scratch(`${label}-drive`);
  const ledgerPath = path.join(scratch(`${label}-ledger`), "ledger.json");
  return { home, drive, ledgerPath };
}

/** One night: plan against the ledger, copy what is due. */
async function night(f, { budgetBytes = 1e12, now = Date.now() } = {}) {
  const walk = walkSet(set, { home: f.home });
  const plan = planMirror(set, walk, loadLedger(f.ledgerPath).ledger, { budgetBytes, now });
  const outcomes = [];
  for (const file of plan.todo) outcomes.push(await copyMirrorFile(f.home, file, { offsiteDir: f.drive, ledgerPath: f.ledgerPath, now }));
  return { plan, outcomes };
}

test("media land in Drive as ordinary files under the set's folder, with dot names encoded", async () => {
  const f = fixture("layout");
  const bytes = crypto.randomBytes(5000);
  write(f.home, "Pictures/AI Images/holiday photo.png", bytes);
  write(f.home, ".codex/generated_images/cover.png", crypto.randomBytes(100));
  const { outcomes } = await night(f);
  assert.equal(outcomes.filter((item) => item.copied).length, 2);
  assert.ok(fs.readFileSync(path.join(f.drive, "media-libraries/Pictures/AI Images/holiday photo.png")).equals(bytes));
  assert.ok(fs.existsSync(path.join(f.drive, "media-libraries/%2Ecodex/generated_images/cover.png")));
  const ledger = loadLedger(f.ledgerPath).ledger;
  assert.equal(ledger["media-libraries/Pictures/AI Images/holiday photo.png"].sha256, crypto.createHash("sha256").update(bytes).digest("hex"));
  assert.equal(mirrorKey("media-libraries", ".codex/x/y.png"), "media-libraries/%2Ecodex/x/y.png");
  assert.equal(mirrorSetOf("media-libraries/Pictures/a.png", ["media-libraries"]), "media-libraries");
  assert.equal(mirrorSetOf("mac-20261002T000000000Z-app-state.tar.gz", ["media-libraries"]), null);
});

test("a second night copies nothing that has not changed; a changed file replaces its copy", async () => {
  const f = fixture("again");
  write(f.home, "Pictures/a.png", crypto.randomBytes(2000));
  write(f.home, "Pictures/b.png", crypto.randomBytes(2000));
  await night(f);
  const second = await night(f);
  assert.equal(second.plan.todo.length, 0);
  assert.equal(second.plan.upToDate, 2);
  const changed = crypto.randomBytes(2000);
  write(f.home, "Pictures/a.png", changed, 2);
  const third = await night(f);
  assert.equal(third.outcomes.filter((item) => item.copied).length, 1);
  assert.ok(fs.readFileSync(path.join(f.drive, "media-libraries/Pictures/a.png")).equals(changed));
});

test("a same-size change within the same second is still copied (ctime and inode are in the stamp)", async () => {
  const f = fixture("same-second");
  write(f.home, "Pictures/a.png", Buffer.alloc(1000, 1));
  const before = fs.statSync(path.join(f.home, "Pictures/a.png"));
  await night(f);
  fs.writeFileSync(path.join(f.home, "Pictures/a.png"), Buffer.alloc(1000, 2));
  fs.utimesSync(path.join(f.home, "Pictures/a.png"), before.atime, before.mtime);
  const second = await night(f);
  assert.equal(second.outcomes.filter((item) => item.copied).length, 1);
  assert.ok(fs.readFileSync(path.join(f.drive, "media-libraries/Pictures/a.png")).equals(Buffer.alloc(1000, 2)));
});

test("deleting a source file never deletes its Drive copy", async () => {
  const f = fixture("delete");
  write(f.home, "Pictures/a.png", crypto.randomBytes(500));
  write(f.home, "Pictures/b.png", crypto.randomBytes(500));
  await night(f);
  fs.rmSync(path.join(f.home, "Pictures/a.png"));
  await night(f);
  assert.ok(fs.existsSync(path.join(f.drive, "media-libraries/Pictures/a.png")));
});

test("the budget stops at the cap, oldest first, and one file larger than the budget may go first", () => {
  const home = scratch("budget");
  write(home, "Pictures/1.png", Buffer.alloc(400), 10);
  write(home, "Pictures/2.png", Buffer.alloc(400), 9);
  write(home, "Pictures/3.png", Buffer.alloc(400), 8);
  const plan = planMirror(set, walkSet(set, { home }), {}, { budgetBytes: 1000 });
  assert.deepEqual(plan.todo.map((file) => file.rel), ["Pictures/1.png", "Pictures/2.png"]);
  assert.equal(plan.deferred, 1);
  assert.equal(plan.deferredBytes, 400);

  const big = scratch("budget-big");
  write(big, "Pictures/huge.mov", Buffer.alloc(5000), 10);
  write(big, "Pictures/small.png", Buffer.alloc(100), 9);
  assert.deepEqual(planMirror(set, walkSet(set, { home: big }), {}, { budgetBytes: 1000 }).todo.map((file) => file.rel), ["Pictures/huge.mov"]);
});

test("a file still being written waits for the settle time, and files already on Drive elsewhere are skipped", () => {
  const home = scratch("settle");
  write(home, "Pictures/fresh.png", Buffer.alloc(10), 0);
  write(home, "Pictures/old.png", Buffer.alloc(10), 5);
  write(home, "Pictures/elsewhere.m4a", Buffer.alloc(10), 5);
  const plan = planMirror(set, walkSet(set, { home }), {}, { budgetBytes: 1e9, onDrive: (rel, size) => rel.endsWith("elsewhere.m4a") && size === 10 });
  assert.deepEqual(plan.todo.map((file) => file.rel), ["Pictures/old.png"]);
  assert.equal(plan.settling, 1);
  assert.equal(plan.skippedOnDrive, 1);
});

test("a lost ledger re-copies nothing: matching Drive copies are hashed and adopted", async () => {
  const f = fixture("lost");
  write(f.home, "Pictures/a.png", crypto.randomBytes(3000));
  await night(f);
  fs.rmSync(f.ledgerPath);
  const again = await night(f);
  assert.deepEqual(again.outcomes.map((item) => Boolean(item.adopted)), [true]);
  assert.ok(loadLedger(f.ledgerPath).ledger["media-libraries/Pictures/a.png"]);
});

test("a file that changes while it is copied is not counted, and leaves no partial copy", async () => {
  const f = fixture("race");
  write(f.home, "Pictures/a.png", crypto.randomBytes(1000));
  const [file] = planMirror(set, walkSet(set, { home: f.home }), {}, { budgetBytes: 1e9 }).todo;
  write(f.home, "Pictures/a.png", crypto.randomBytes(1000), 1);
  const outcome = await copyMirrorFile(f.home, file, { offsiteDir: f.drive, ledgerPath: f.ledgerPath });
  assert.equal(outcome.changed, true);
  assert.deepEqual(fs.readdirSync(f.drive), []);
});

test("a source swapped for a symlink is never copied", async () => {
  const f = fixture("swap");
  write(f.home, "outside.txt", "must never be mirrored");
  write(f.home, "Pictures/a.png", crypto.randomBytes(500));
  const [file] = planMirror(set, walkSet(set, { home: f.home }), {}, { budgetBytes: 1e9 }).todo;
  fs.rmSync(path.join(f.home, "Pictures/a.png"));
  fs.symlinkSync(path.join(f.home, "outside.txt"), path.join(f.home, "Pictures/a.png"));
  const outcome = await copyMirrorFile(f.home, file, { offsiteDir: f.drive, ledgerPath: f.ledgerPath });
  assert.equal(outcome.changed, true);
  assert.equal(fs.existsSync(path.join(f.drive, "media-libraries/Pictures/a.png")), false);
});

test("a Drive copy that reads back wrong is never recorded", async () => {
  const f = fixture("readback");
  write(f.home, "Pictures/a.png", crypto.randomBytes(800));
  const [file] = planMirror(set, walkSet(set, { home: f.home }), {}, { budgetBytes: 1e9 }).todo;
  const corruptRead = (target) => Buffer.concat([fs.readFileSync(target), Buffer.from("x")]);
  await assert.rejects(copyMirrorFile(f.home, file, { offsiteDir: f.drive, ledgerPath: f.ledgerPath, readFile: corruptRead }), (error) => error.code === "MIRROR_MISMATCH");
  assert.equal(loadLedger(f.ledgerPath).ledger["media-libraries/Pictures/a.png"], undefined);
});

// ---- review of the rework

test("the Drive path encoding is reversible, so two names can never collide", () => {
  const names = [".foo/a.png", "_foo/a.png", "%2Efoo/a.png", "a%b/c.png"];
  const keys = names.map((rel) => mirrorKey("media", rel));
  assert.equal(new Set(keys).size, names.length);
  for (const [index, key] of keys.entries()) assert.equal(mirrorRelOf(key), names[index]);
});

test("a replacement that reads back wrong never displaces the proven copy", async () => {
  const f = fixture("replace");
  const first = crypto.randomBytes(700);
  write(f.home, "Pictures/a.png", first);
  await night(f);
  write(f.home, "Pictures/a.png", crypto.randomBytes(700), 2);
  const [file] = planMirror(set, walkSet(set, { home: f.home }), loadLedger(f.ledgerPath).ledger, { budgetBytes: 1e9 }).todo;
  const corruptRead = (target) => Buffer.concat([fs.readFileSync(target), Buffer.from("x")]);
  await assert.rejects(copyMirrorFile(f.home, file, { offsiteDir: f.drive, ledgerPath: f.ledgerPath, readFile: corruptRead }));
  assert.ok(fs.readFileSync(path.join(f.drive, "media-libraries/Pictures/a.png")).equals(first), "the proven copy is still there");
  assert.deepEqual(fs.readdirSync(path.join(f.drive, "media-libraries/Pictures")), ["a.png"], "no temp file left");
});

test("a Drive copy that went missing is copied again, not called up to date", async () => {
  const f = fixture("missing");
  write(f.home, "Pictures/a.png", crypto.randomBytes(300));
  await night(f);
  fs.rmSync(path.join(f.drive, "media-libraries/Pictures/a.png"));
  const walk = walkSet(set, { home: f.home });
  const plan = planMirror(set, walk, loadLedger(f.ledgerPath).ledger, { budgetBytes: 1e9, existsOnDrive: (key) => fs.existsSync(path.join(f.drive, key)) });
  assert.equal(plan.todo.length, 1);
  assert.equal(plan.missingOnDrive, 1);
});

test("the oversized-first-file allowance can be withheld (it is shared across sets and destinations)", () => {
  const home = scratch("oversized");
  write(home, "Pictures/huge.mov", Buffer.alloc(5000), 10);
  const plan = planMirror(set, walkSet(set, { home }), {}, { budgetBytes: 1000, oversizedAllowed: false });
  assert.equal(plan.todo.length, 0);
  assert.equal(plan.deferred, 1);
});
