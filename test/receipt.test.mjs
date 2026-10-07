import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  allSourcesCompleteForReceipt,
  createReceipt,
  isCompleteVerifiedRun,
  publishReceipt,
  RECEIPT_ENDPOINT_SERVICE,
  RECEIPT_SECRET_SERVICE,
  validateReceipt,
} from "../scripts/receipt.mjs";

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "church-receipt-test-"));
  const encryptedPath = path.join(root, "daily-2026-08-27-supabase-preaching.json.enc");
  const encryptedBytes = Buffer.from("synthetic encrypted bytes");
  fs.writeFileSync(encryptedPath, encryptedBytes, { mode: 0o600 });
  const endpoint = "https://lvzion.example.test/api/internal/worship-backup-receipts";
  const secret = "synthetic-secret-never-printed";
  const keychainReader = (service) => ({
    [RECEIPT_ENDPOINT_SERVICE]: endpoint,
    [RECEIPT_SECRET_SERVICE]: secret,
  }[service] ?? "");
  const receipt = createReceipt({
    runId: "run-20260827-00000001",
    completedAt: "2026-08-27T18:00:00.000Z",
    snapshot: { tables: 489, rows: 9015, skipped: 82 },
    sourceBackup: { source: "supabase-preaching" },
    allSourcesComplete: true,
    encryptedPath,
    offsite: { ok: true, total: 110 },
    now: new Date("2026-08-27T18:00:05.000Z"),
  });
  return { root, encryptedPath, encryptedBytes, endpoint, secret, keychainReader, receipt };
}

test("a receipt contains only aggregate timing, counts, and encrypted digests", () => {
  const f = fixture();
  validateReceipt(f.receipt);

  assert.equal(f.receipt.source, "supabase-preaching");
  assert.equal(f.receipt.encrypted.bytes, f.encryptedBytes.length);
  assert.equal(
    f.receipt.encrypted.sha256,
    createHash("sha256").update(f.encryptedBytes).digest("hex"),
  );
  assert.deepEqual(f.receipt.counts, { tables: 489, rows: 9015, skipped: 82 });
  assert.deepEqual(f.receipt.offsite, { verified: true, encryptedFileCount: 110 });

  const serialized = JSON.stringify(f.receipt);
  assert.equal(serialized.includes(f.encryptedPath), false);
  assert.equal(serialized.includes("synthetic encrypted bytes"), false);
  assert.equal(serialized.includes("synthetic-secret-never-printed"), false);
  assert.equal(Object.hasOwn(f.receipt, "path"), false);
  assert.equal(Object.hasOwn(f.receipt, "members"), false);
});

test("receipt eligibility requires a complete source run and verified offsite sync", () => {
  const f = fixture();
  const sourceBackup = { source: "supabase-preaching" };

  assert.equal(
    isCompleteVerifiedRun({
      sourceBackup,
      allSourcesComplete: true,
      offsite: { ok: true, total: 110 },
    }),
    true,
  );
  for (const candidate of [
    { sourceBackup: undefined, allSourcesComplete: true, offsite: { ok: true, total: 110 } },
    { sourceBackup, allSourcesComplete: false, offsite: { ok: true, total: 110 } },
    { sourceBackup, allSourcesComplete: true, offsite: { ok: false, total: 110 } },
    { sourceBackup, allSourcesComplete: true, offsite: { ok: true, total: 0 } },
  ]) {
    assert.equal(isCompleteVerifiedRun(candidate), false);
  }
  assert.ok(f.receipt);
});

test("receipt creation fails closed when the source run or offsite verification is incomplete", () => {
  const f = fixture();
  for (const overrides of [
    { sourceBackup: undefined, allSourcesComplete: true, offsite: { ok: true, total: 110 } },
    { sourceBackup: { source: "supabase-preaching" }, allSourcesComplete: false, offsite: { ok: true, total: 110 } },
    { sourceBackup: { source: "supabase-preaching" }, allSourcesComplete: true, offsite: { ok: false, total: 110 } },
  ]) {
    assert.throws(
      () => createReceipt({
        runId: "run-20260827-00000001",
        completedAt: "2026-08-27T18:00:00.000Z",
        snapshot: { tables: 489, rows: 9015, skipped: 82 },
        encryptedPath: f.encryptedPath,
        now: new Date("2026-08-27T18:00:05.000Z"),
        ...overrides,
      }),
      /incomplete run/,
    );
  }
});

// Since 2026-10-02 the backups are plain .json and .sqlite files (Anthony's
// decision), so the receipt digests those; anything that is not a backup file
// is still refused.
test("receipt creation refuses to digest a file that is not a backup", () => {
  const f = fixture();
  assert.throws(
    () => createReceipt({
      runId: "run-20260827-00000001",
      completedAt: "2026-08-27T18:00:00.000Z",
      snapshot: { tables: 489, rows: 9015, skipped: 82 },
      sourceBackup: { source: "supabase-preaching" },
      allSourcesComplete: true,
      encryptedPath: path.join(f.root, "notes.txt"),
      offsite: { ok: true, total: 110 },
      now: new Date("2026-08-27T18:00:05.000Z"),
    }),
    /incomplete run/,
  );
});

test("publisher reads endpoint and secret from Keychain and sends one idempotent request", async () => {
  const f = fixture();
  const calls = [];
  const result = await publishReceipt(f.receipt, {
    keychainReader: f.keychainReader,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return { ok: true, status: 201 };
    },
    delayMs: 0,
  });

  assert.deepEqual(result, { ok: true, attempts: 1, status: 201 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, f.endpoint);
  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${f.secret}`);
  assert.equal(calls[0].options.headers["Idempotency-Key"], f.receipt.runId);
  assert.deepEqual(JSON.parse(calls[0].options.body), f.receipt);
});

test("publisher retries a transient endpoint failure and succeeds without changing the receipt", async () => {
  const f = fixture();
  let calls = 0;
  const sleepCalls = [];
  const result = await publishReceipt(f.receipt, {
    keychainReader: f.keychainReader,
    fetchImpl: async () => {
      calls += 1;
      return calls === 1 ? { ok: false, status: 503 } : { ok: true, status: 200 };
    },
    attempts: 3,
    delayMs: 7,
    sleep: async (ms) => sleepCalls.push(ms),
  });

  assert.deepEqual(result, { ok: true, attempts: 2, status: 200 });
  assert.equal(calls, 2);
  assert.deepEqual(sleepCalls, [7]);
});

test("publisher reports the actual terminal HTTP attempt", async () => {
  const f = fixture();
  let calls = 0;
  const result = await publishReceipt(f.receipt, {
    keychainReader: f.keychainReader,
    fetchImpl: async () => {
      calls += 1;
      return { ok: false, status: 401 };
    },
    sleep: async () => {},
  });

  assert.deepEqual(result, { ok: false, attempts: 1, reason: "http_401", status: 401 });
  assert.equal(calls, 1);
});

test("publisher clears an earlier HTTP status when the terminal retry is a network error", async () => {
  const f = fixture();
  let calls = 0;
  const result = await publishReceipt(f.receipt, {
    keychainReader: f.keychainReader,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 503 };
      throw new Error("endpoint unavailable");
    },
    attempts: 2,
    delayMs: 0,
    sleep: async () => {},
  });

  assert.deepEqual(result, { ok: false, attempts: 2, reason: "network_error" });
  assert.equal(calls, 2);
});

test("publisher reports unavailable delivery without throwing or making the backup fail", async () => {
  const f = fixture();
  let calls = 0;
  const result = await publishReceipt(f.receipt, {
    keychainReader: f.keychainReader,
    fetchImpl: async () => {
      calls += 1;
      throw new Error("endpoint unavailable");
    },
    attempts: 3,
    delayMs: 0,
    sleep: async () => {},
  });

  assert.deepEqual(result, { ok: false, attempts: 3, reason: "network_error" });
  assert.equal(calls, 3);
  assert.equal(JSON.stringify(result).includes(f.secret), false);
});

test("publisher does not call the endpoint when the Keychain settings are missing", async () => {
  const f = fixture();
  let calls = 0;
  const result = await publishReceipt(f.receipt, {
    keychainReader: () => "",
    fetchImpl: async () => {
      calls += 1;
      return { ok: true, status: 200 };
    },
  });

  assert.deepEqual(result, { ok: false, attempts: 0, reason: "receipt_not_configured" });
  assert.equal(calls, 0);
});

test("publisher rejects an invalid receipt before reading or sending credentials", async () => {
  let keychainCalls = 0;
  let fetchCalls = 0;
  const result = await publishReceipt({ format: "not-a-receipt" }, {
    keychainReader: () => {
      keychainCalls += 1;
      return "unexpected";
    },
    fetchImpl: async () => {
      fetchCalls += 1;
      return { ok: true, status: 200 };
    },
  });

  assert.deepEqual(result, { ok: false, attempts: 0, reason: "invalid_receipt" });
  assert.equal(keychainCalls, 0);
  assert.equal(fetchCalls, 0);
});

test("a pending or failing non-gating source never withholds the Preaching receipt", () => {
  const gating = [
    { name: "lv-zion-duties", state: "ok" },
    { name: "supabase-preaching", state: "ok" },
    { name: "personal-plaud", state: "ok" },
  ];
  // The new LV Zion App database is backed up but does not gate the receipt.
  assert.equal(
    allSourcesCompleteForReceipt({
      results: [...gating, { name: "supabase-lvzion", state: "pending" }],
      failures: [],
    }),
    true,
  );
  assert.equal(
    allSourcesCompleteForReceipt({
      results: [...gating, { name: "supabase-lvzion", state: "fail" }],
      failures: ["supabase-lvzion: ECONNREFUSED: paused project"],
    }),
    true,
  );
  // A gating source that is pending or failing still blocks the receipt.
  assert.equal(
    allSourcesCompleteForReceipt({
      results: [...gating.slice(0, 2), { name: "personal-plaud", state: "pending" }],
      failures: [],
    }),
    false,
  );
  assert.equal(
    allSourcesCompleteForReceipt({
      results: [...gating.slice(0, 2), { name: "personal-plaud", state: "fail" }],
      failures: ["personal-plaud: database file not found"],
    }),
    false,
  );
  // A Sunday weekly-promotion failure of the non-gating source's own file is excused too.
  assert.equal(
    allSourcesCompleteForReceipt({
      results: [...gating, { name: "supabase-lvzion", state: "ok" }],
      failures: ["weekly promotion daily-2026-10-12-supabase-lvzion.json: EACCES"],
    }),
    true,
  );
  // Failures that belong to no source (weekly promotion, offsite) still block it.
  assert.equal(
    allSourcesCompleteForReceipt({
      results: gating,
      failures: ["weekly promotion daily-2026-10-12-supabase-preaching.json: EACCES"],
    }),
    false,
  );
  assert.equal(allSourcesCompleteForReceipt({ results: gating, failures: ["offsite: DRIVE_UNAVAILABLE"] }), false);
  // The non-gating set can be widened or emptied explicitly.
  assert.equal(
    allSourcesCompleteForReceipt({
      results: [...gating, { name: "supabase-lvzion", state: "pending" }],
      failures: [],
      nonGating: new Set(),
    }),
    false,
  );
  assert.equal(allSourcesCompleteForReceipt({ results: null, failures: [] }), false);
});
