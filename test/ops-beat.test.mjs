import assert from "node:assert/strict";
import test from "node:test";

import { buildBeat, sendBeat } from "../scripts/ops-beat.mjs";

test("a beat follows schema v1 and trims detail to 140 characters", () => {
  const beat = buildBeat({ job: "church-cloud-backup", status: "ok", detail: "x".repeat(300), runId: 42, durationS: 61.6, now: new Date("2026-10-06T10:23:00Z") });
  assert.deepEqual(Object.keys(beat).sort(), ["detail", "duration_s", "host", "job", "run_id", "status", "ts", "v"]);
  assert.equal(beat.v, 1);
  assert.equal(beat.host, "gha");
  assert.equal(beat.ts, "2026-10-06T10:23:00.000Z");
  assert.equal(beat.duration_s, 62);
  assert.equal(beat.detail.length, 140);
  assert.throws(() => buildBeat({ job: "Bad Job", status: "ok" }), /invalid job/);
  assert.throws(() => buildBeat({ job: "church-cloud-backup", status: "great" }), /invalid beat status/);
});

test("without OPS_BEAT_URL or OPS_TOKEN_CLOUD the beat is a logged no-op", async () => {
  const logs = [];
  let called = false;
  const result = await sendBeat({ job: "church-cloud-backup", status: "start" }, { env: {}, fetchImpl: async () => { called = true; }, log: (l) => logs.push(l) });
  assert.equal(result.skipped, true);
  assert.equal(called, false);
  assert.match(logs[0], /ops beat skipped/);
});

test("the token travels only in the X-Ops-Token header, and a failed beat never throws", async () => {
  const seen = [];
  const env = { OPS_BEAT_URL: "https://ops.example.test/beat", OPS_TOKEN_CLOUD: "synthetic-token", GITHUB_RUN_ID: "77" };
  await sendBeat({ job: "church-cloud-backup", status: "ok" }, { env, fetchImpl: async (url, init) => { seen.push({ url, init }); return new Response("{}"); }, log: () => {} });
  assert.equal(seen[0].init.headers["X-Ops-Token"], "synthetic-token");
  assert.doesNotMatch(seen[0].init.body, /synthetic-token/);
  assert.equal(JSON.parse(seen[0].init.body).run_id, "77");
  const logs = [];
  const failed = await sendBeat({ job: "church-cloud-backup", status: "fail" }, { env, fetchImpl: async () => { throw new TypeError("offline"); }, log: (l) => logs.push(l) });
  assert.equal(failed.ok, false);
  assert.match(logs[0], /ops beat failed \(fail\): TypeError/);
});
