import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createReceipt, publishReceipt } from "../scripts/receipt.mjs";

function receipt() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-env-"));
  const file = path.join(dir, "2026-10-06T1023Z-supabase-preaching.json");
  fs.writeFileSync(file, "{\"synthetic\":true}");
  return createReceipt({
    runId: "run-20261006-00000001",
    completedAt: "2026-10-06T10:24:00.000Z",
    snapshot: { tables: 2, rows: 3, skipped: 4 },
    sourceBackup: { source: "supabase-preaching" },
    allSourcesComplete: true,
    encryptedPath: file,
    offsite: { ok: true, total: 8, pending: 0, verifiedByRead: 8, verifiedByLedger: 0 },
    now: new Date("2026-10-06T10:25:00.000Z"),
  });
}

test("the cloud job's receipt settings come from the environment, and the Keychain is never read", async () => {
  const seen = [];
  const result = await publishReceipt(receipt(), {
    env: { LV_ZION_BACKUP_RECEIPT_ENDPOINT: "https://lvzion.example.test/api/internal/worship-backup-receipts", LV_ZION_BACKUP_RECEIPT_SECRET: "synthetic-secret" },
    keychainReader: () => { throw new Error("the Keychain must not be read in the cloud"); },
    fetchImpl: async (url, init) => { seen.push({ url, init }); return new Response("{}", { status: 201 }); },
  });
  assert.equal(result.ok, true);
  assert.equal(seen[0].init.headers.Authorization, "Bearer synthetic-secret");
  assert.deepEqual(JSON.parse(seen[0].init.body).offsite, { verified: true, encryptedFileCount: 8 });
});

test("on the Mac (no env) the Keychain is still the source", async () => {
  const seen = [];
  const result = await publishReceipt(receipt(), {
    env: {},
    keychainReader: (service) => ({ "church-backup-receipt-endpoint": "https://lvzion.example.test/r", "church-backup-receipt-secret-v1": "kc-secret" })[service],
    fetchImpl: async (url, init) => { seen.push({ url, init }); return new Response("{}", { status: 201 }); },
  });
  assert.equal(result.ok, true);
  assert.equal(seen[0].url, "https://lvzion.example.test/r");
});

test("an http endpoint from the environment is refused", async () => {
  const result = await publishReceipt(receipt(), {
    env: { LV_ZION_BACKUP_RECEIPT_ENDPOINT: "http://lvzion.example.test/r", LV_ZION_BACKUP_RECEIPT_SECRET: "s" },
    keychainReader: () => "",
    fetchImpl: async () => { throw new Error("must not send"); },
  });
  assert.deepEqual(result, { ok: false, attempts: 0, reason: "receipt_endpoint_invalid" });
});
