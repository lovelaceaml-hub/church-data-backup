import assert from "node:assert/strict";
import test from "node:test";

import {
  DriveError,
  createDrive,
  digests,
  getAccessToken,
  nextOffset,
  planRetention,
  sharingProblems,
  tierFor,
} from "../scripts/drive-api.mjs";
import { createFakeGoogle } from "./fixtures/fake-google.mjs";

const noSleep = async () => {};

test("a refresh token becomes an access token; a refused grant reports only its error code", async () => {
  const { fetchImpl } = createFakeGoogle();
  const token = await getAccessToken({ clientId: "id", clientSecret: "s", refreshToken: "r", fetchImpl });
  assert.equal(token, "synthetic-drive-access");

  const refused = async () => new Response(JSON.stringify({ error: "invalid_grant", error_description: "Token has been expired or revoked." }), { status: 400 });
  await assert.rejects(getAccessToken({ clientId: "id", clientSecret: "s", refreshToken: "r", fetchImpl: refused }), (error) => {
    assert.equal(error.code, "invalid_grant");
    assert.doesNotMatch(error.message, /revoked|r\b/);
    return true;
  });
  await assert.rejects(getAccessToken({ clientId: "", clientSecret: "s", refreshToken: "r", fetchImpl }), /not configured/);
});

test("a token with a broader Drive scope than drive.file is refused", async () => {
  const { fetchImpl } = createFakeGoogle({ scope: "https://www.googleapis.com/auth/drive" });
  await assert.rejects(getAccessToken({ clientId: "id", clientSecret: "s", refreshToken: "r", fetchImpl }), (error) => error.code === "scope_too_broad");
});

test("a chunked resumable upload survives a failed chunk and verifies by size, md5 and sha256", async () => {
  const fake = createFakeGoogle({ chunkFailures: 1 });
  const drive = createDrive({ token: "t", fetchImpl: fake.fetchImpl, sleep: noSleep, chunkBytes: 256 * 1024, pollDelayMs: 0 });
  const buffer = Buffer.alloc(700 * 1024, 7);
  const id = await drive.uploadBuffer({ name: "a.dump", parentId: "folder", buffer, appProperties: { cdb: "v1" } });
  const stored = fake.state.files.get(id);
  assert.equal(stored.bytes.length, buffer.length);
  assert.ok(stored.bytes.equals(buffer));
  const check = await drive.verify(id, digests(buffer));
  assert.deepEqual(check, { ok: true, size: true, md5: true, sha256: true });
});

test("a copy whose bytes differ on Drive does not verify", async () => {
  const fake = createFakeGoogle({ corrupt: () => true });
  const drive = createDrive({ token: "t", fetchImpl: fake.fetchImpl, sleep: noSleep, pollDelayMs: 0 });
  const buffer = Buffer.from("plain backup bytes");
  const id = await drive.uploadBuffer({ name: "x.json", parentId: "folder", buffer });
  const check = await drive.verify(id, digests(buffer));
  assert.equal(check.ok, false);
  assert.equal(check.sha256, false);
});

test("an empty file uploads and verifies", async () => {
  const fake = createFakeGoogle();
  const drive = createDrive({ token: "t", fetchImpl: fake.fetchImpl, sleep: noSleep, pollDelayMs: 0 });
  const id = await drive.uploadBuffer({ name: "empty.json", parentId: "folder", buffer: Buffer.alloc(0) });
  assert.equal((await drive.verify(id, digests(Buffer.alloc(0)))).ok, true);
});

test("Drive 308 range headers resume at the next byte", () => {
  assert.equal(nextOffset("bytes=0-262143"), 262144);
  assert.equal(nextOffset(null), 0);
});

test("the sharing check passes only a folder with a single owner permission", () => {
  const owner = { id: "1", type: "user", role: "owner", emailAddress: "owner@example.test" };
  assert.deepEqual(sharingProblems([owner]), []);
  assert.deepEqual(sharingProblems([owner], { ownerEmail: "OWNER@example.test" }), []);
  assert.equal(sharingProblems([owner], { ownerEmail: "someone@example.test" }).length, 1);
  assert.match(sharingProblems([owner, { id: "anyoneWithLink", type: "anyone", role: "reader" }]).join(), /1 extra permission\(s\) \(anyone:reader\)/);
  assert.match(sharingProblems([owner, { id: "2", type: "user", role: "writer", emailAddress: "x@example.test" }]).join(), /user:writer/);
  assert.match(sharingProblems([]).join(), /exactly one owner/);
});

test("tiers: monthly on the 1st, weekly on Sunday, daily otherwise, adhoc for on-demand runs", () => {
  assert.equal(tierFor(new Date("2026-11-01T10:23:00Z")), "monthly"); // a Sunday and the 1st
  assert.equal(tierFor(new Date("2026-10-11T10:23:00Z")), "weekly");
  assert.equal(tierFor(new Date("2026-10-06T10:23:00Z")), "daily");
  assert.equal(tierFor(new Date("2026-10-11T10:23:00Z"), { scheduled: false }), "adhoc");
});

function file(id, source, tier, ts, verified = true) {
  return { id, appProperties: { cdb: "v1", source, tier, ts, ...(verified ? { verified: "1" } : {}) } };
}

test("retention keeps 14 daily per source and trashes only older copies behind 14 newer verified ones", () => {
  const files = [];
  for (let day = 1; day <= 20; day += 1) files.push(file(`d${day}`, "lvz-rooms", "daily", `2026-09-${String(day).padStart(2, "0")}T10:23:00Z`));
  files.push(file("other", "lv-wm-prayer", "daily", "2026-08-01T10:23:00Z"));
  const trash = planRetention(files).map((f) => f.id).sort();
  assert.deepEqual(trash, ["d1", "d2", "d3", "d4", "d5", "d6"]);
});

test("unverified newer copies never push a verified copy out, but stale unverified ones are cleaned up", () => {
  const files = [];
  for (let day = 1; day <= 14; day += 1) files.push(file(`v${day}`, "lvz-rooms", "daily", `2026-09-${String(day).padStart(2, "0")}T10:23:00Z`));
  for (let day = 15; day <= 25; day += 1) files.push(file(`u${day}`, "lvz-rooms", "daily", `2026-09-${day}T10:23:00Z`, false));
  assert.deepEqual(planRetention(files), []);
  files.push(file("old-unverified", "lvz-rooms", "daily", "2026-08-01T10:23:00Z", false));
  assert.deepEqual(planRetention(files).map((f) => f.id), ["old-unverified"]);
});

test("weekly keeps 8, monthly keeps 12, and untagged or unknown-tier files are never touched", () => {
  const files = [];
  for (let w = 1; w <= 10; w += 1) files.push(file(`w${w}`, "manifest", "weekly", `2026-0${Math.ceil(w / 4)}-${String(w).padStart(2, "0")}T00:00:00Z`));
  for (let m = 1; m <= 13; m += 1) files.push(file(`m${m}`, "manifest", "monthly", `2025-${String(m).padStart(2, "0")}-01T00:00:00Z`));
  files.push({ id: "foreign", appProperties: { source: "manifest", tier: "daily", ts: "2000-01-01" } });
  files.push(file("check", "bootstrap", "check", "2000-01-01T00:00:00Z"));
  const trash = planRetention(files).map((f) => f.id).sort();
  assert.deepEqual(trash, ["m1", "w1", "w2"]);
});

test("a non-retryable Drive error is reported with its status and no body", async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ error: { errors: [{ reason: "insufficientPermissions" }], message: "secret-ish detail" } }), { status: 403 });
  const drive = createDrive({ token: "t", fetchImpl, sleep: noSleep });
  await assert.rejects(drive.getFile("abc"), (error) => {
    assert.ok(error instanceof DriveError);
    assert.equal(error.status, 403);
    assert.match(error.message, /403 insufficientPermissions/);
    assert.doesNotMatch(error.message, /secret-ish/);
    return true;
  });
});
