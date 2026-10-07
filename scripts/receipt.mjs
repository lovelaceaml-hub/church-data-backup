import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { isChurchBackupName, keychain } from "./common.mjs";

export const RECEIPT_FORMAT = "lv-zion-backup-receipt";
// Kept at 1 deliberately. The completion review predicted that the receipt
// endpoint, which lives outside this repository, might reject a bumped version,
// and the first launchd run after the bump proved it: http_400 on every POST.
// The honesty requirement the version bump was meant to serve is met instead by
// `verified` being computed truthfully below and by refusing to emit a receipt
// at all while any offsite file is still unread, so the wire format stays
// exactly what the endpoint already accepts.
export const RECEIPT_VERSION = 1;
export const RECEIPT_SOURCE = "supabase-preaching";
export const RECEIPT_ENDPOINT_SERVICE = "church-backup-receipt-endpoint";
export const RECEIPT_SECRET_SERVICE = "church-backup-receipt-secret-v1";

const DEFAULT_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 1_000;
const DEFAULT_TIMEOUT_MS = 15_000;

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value, expected) {
  if (!isRecord(value)) return false;
  const actual = Object.keys(value).sort();
  return actual.length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}

function isNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isIsoTimestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isSha256(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

/** Create the idempotency key for one backup run. */
export function newReceiptRunId() {
  return randomUUID();
}

/**
 * The receipt is intentionally a small, closed shape. Keeping validation here
 * prevents a future caller from accidentally sending a backup path or row.
 */
export function validateReceipt(receipt) {
  if (
    !hasExactKeys(receipt, [
      "format",
      "version",
      "runId",
      "source",
      "completedAt",
      "verifiedAt",
      "counts",
      "encrypted",
      "offsite",
    ]) ||
    receipt.format !== RECEIPT_FORMAT ||
    (receipt.version !== RECEIPT_VERSION && receipt.version !== 1) ||
    typeof receipt.runId !== "string" ||
    !/^[A-Za-z0-9_-]{8,128}$/.test(receipt.runId) ||
    receipt.source !== RECEIPT_SOURCE ||
    !isIsoTimestamp(receipt.completedAt) ||
    !isIsoTimestamp(receipt.verifiedAt) ||
    Date.parse(receipt.verifiedAt) < Date.parse(receipt.completedAt)
  ) {
    throw new Error("Backup receipt has an invalid top-level shape.");
  }

  if (
    !hasExactKeys(receipt.counts, ["tables", "rows", "skipped"]) ||
    !isNonNegativeInteger(receipt.counts.tables) ||
    !isNonNegativeInteger(receipt.counts.rows) ||
    !isNonNegativeInteger(receipt.counts.skipped)
  ) {
    throw new Error("Backup receipt has invalid snapshot counts.");
  }

  if (
    !hasExactKeys(receipt.encrypted, ["bytes", "sha256"]) ||
    !Number.isSafeInteger(receipt.encrypted.bytes) ||
    receipt.encrypted.bytes <= 0 ||
    !isSha256(receipt.encrypted.sha256)
  ) {
    throw new Error("Backup receipt has invalid encrypted-file evidence.");
  }

  const hasCounts = hasExactKeys(receipt.offsite, [
    "encryptedFileCount",
    "pending",
    "verified",
    "verifiedByLedger",
    "verifiedByRead",
  ]);
  const isLegacy = hasExactKeys(receipt.offsite, ["verified", "encryptedFileCount"]);

  if (!hasCounts && !isLegacy) {
    throw new Error("Backup receipt has invalid offsite evidence.");
  }

  if (
    typeof receipt.offsite.verified !== "boolean" ||
    !Number.isSafeInteger(receipt.offsite.encryptedFileCount) ||
    receipt.offsite.encryptedFileCount <= 0
  ) {
    throw new Error("Backup receipt has invalid offsite evidence.");
  }

  if (hasCounts) {
    if (
      !isNonNegativeInteger(receipt.offsite.verifiedByRead) ||
      !isNonNegativeInteger(receipt.offsite.verifiedByLedger) ||
      !isNonNegativeInteger(receipt.offsite.pending) ||
      (receipt.offsite.pending > 0 && receipt.offsite.verified === true)
    ) {
      throw new Error("Backup receipt has invalid offsite evidence.");
    }
  } else if (receipt.offsite.verified !== true) {
    throw new Error("Backup receipt has invalid offsite evidence.");
  }

  return true;
}

/**
 * Sources that are backed up every night but do not gate the Preaching
 * receipt. The receipt belongs to the old LV Zion app's repair gate; a source
 * added later (the new LV Zion App database, October 2026) must never be able
 * to withhold it, or adding a backup would change how an old app behaves.
 * A failure of one of these sources still turns the night red.
 */
export const RECEIPT_NON_GATING_SOURCES = new Set(["supabase-lvzion"]);

/**
 * Whether every receipt-gating source finished ok and no other failure was
 * recorded. `results` is the per-source list ({ name, state }); `failures`
 * is the run's failure list, where a source failure is written as
 * "<name>: <summary>" and other failures (weekly promotion, offsite) carry no
 * source prefix. Pending and failing non-gating sources are ignored here.
 */
export function allSourcesCompleteForReceipt({ results, failures, nonGating = RECEIPT_NON_GATING_SOURCES }) {
  if (!Array.isArray(results) || !Array.isArray(failures)) return false;
  const gatingSourcesOk = results
    .filter((r) => !nonGating.has(r?.name))
    .every((r) => r?.state === "ok");
  // A weekly-promotion failure names the file, e.g.
  // "weekly promotion daily-2026-10-12-supabase-lvzion.json: EACCES".
  const otherFailures = failures.filter(
    (f) =>
      ![...nonGating].some(
        (name) =>
          typeof f === "string" &&
          (f.startsWith(`${name}: `) ||
            (f.startsWith("weekly promotion ") && f.slice(0, f.indexOf(": ")).includes(`-${name}.`))),
      ),
  );
  return gatingSourcesOk && otherFailures.length === 0;
}

/**
 * A receipt may be made only for a complete run whose target snapshot and
 * complete encrypted offsite sync both succeeded.
 */
export function isCompleteVerifiedRun({ sourceBackup, allSourcesComplete, offsite }) {
  return Boolean(
    sourceBackup?.source === RECEIPT_SOURCE &&
      allSourcesComplete === true &&
      offsite?.ok === true &&
      Number.isSafeInteger(offsite.total) &&
      offsite.total > 0 &&
      // No receipt while any offsite file is still unread. The version 1 wire
      // shape can only say verified true or nothing at all, and saying true
      // here would assert a verification that has not happened. During the
      // ledger's first pass this is the normal state for about twelve nights.
      (offsite.pending === undefined || offsite.pending === 0),
  );
}

/**
 * Build a privacy-safe receipt from the aggregate snapshot result and the
 * encrypted file. The file path is used only locally to calculate the digest;
 * it is never copied into the returned payload.
 */
export function createReceipt({
  runId,
  completedAt,
  snapshot,
  sourceBackup,
  allSourcesComplete,
  encryptedPath,
  offsite,
  now = new Date(),
}) {
  if (
    typeof runId !== "string" ||
    !/^[A-Za-z0-9_-]{8,128}$/.test(runId) ||
    !isIsoTimestamp(completedAt) ||
    !isCompleteVerifiedRun({ sourceBackup, allSourcesComplete, offsite }) ||
    !isRecord(snapshot) ||
    typeof encryptedPath !== "string" ||
    !isChurchBackupName(path.basename(encryptedPath)) ||
    !(now instanceof Date) ||
    !Number.isFinite(now.getTime())
  ) {
    throw new Error("Backup receipt cannot be created from an incomplete run.");
  }

  const counts = {
    tables: snapshot.tables,
    rows: snapshot.rows,
    skipped: snapshot.skipped,
  };
  if (
    !isNonNegativeInteger(counts.tables) ||
    !isNonNegativeInteger(counts.rows) ||
    !isNonNegativeInteger(counts.skipped)
  ) {
    throw new Error("Backup receipt cannot be created from invalid snapshot counts.");
  }

  const stat = fs.statSync(encryptedPath);
  if (!stat.isFile() || stat.size <= 0) {
    throw new Error("Backup receipt cannot be created without a backup file.");
  }
  const sha256 = createHash("sha256").update(fs.readFileSync(encryptedPath)).digest("hex");

  const hasCounts =
    offsite.verifiedByRead !== undefined ||
    offsite.verifiedByLedger !== undefined ||
    offsite.pending !== undefined;

  const verifiedByRead = Number.isSafeInteger(offsite.verifiedByRead) ? offsite.verifiedByRead : 0;
  const verifiedByLedger = Number.isSafeInteger(offsite.verifiedByLedger) ? offsite.verifiedByLedger : 0;
  const pendingCount = Number.isSafeInteger(offsite.pending) ? offsite.pending : 0;
  const isOffsiteVerified =
    pendingCount === 0 &&
    (hasCounts ? (verifiedByRead + verifiedByLedger === offsite.total) : true);

  // The wire shape stays the two-key version 1 shape the endpoint accepts. The
  // three counts stay local, in the run's own output and heartbeat, because a
  // receipt this code cannot deliver is worth nothing. `verified` still tells
  // the truth: it is true only when nothing is pending and every file is
  // accounted for by a genuine read or an unexpired ledger row.
  const offsiteEvidence = {
    verified: isOffsiteVerified,
    encryptedFileCount: offsite.total,
  };

  const receipt = {
    format: RECEIPT_FORMAT,
    version: RECEIPT_VERSION,
    runId,
    source: RECEIPT_SOURCE,
    completedAt,
    verifiedAt: now.toISOString(),
    counts,
    encrypted: { bytes: stat.size, sha256 },
    offsite: offsiteEvidence,
  };
  validateReceipt(receipt);
  return receipt;
}

/** Environment names the cloud job uses (GitHub Actions secrets). */
export const RECEIPT_ENDPOINT_ENV = "LV_ZION_BACKUP_RECEIPT_ENDPOINT";
export const RECEIPT_SECRET_ENV = "LV_ZION_BACKUP_RECEIPT_SECRET";

function readReceiptSettings(keychainReader, env = {}) {
  let endpoint;
  let secret;
  const envEndpoint = String(env[RECEIPT_ENDPOINT_ENV] ?? "").trim();
  const envSecret = String(env[RECEIPT_SECRET_ENV] ?? "").trim();
  try {
    // The cloud job has no Keychain: both values come from its secrets. On the
    // Mac neither variable is set and the Keychain is read as before.
    endpoint = envEndpoint || String(keychainReader(RECEIPT_ENDPOINT_SERVICE) ?? "").trim();
    secret = envSecret || String(keychainReader(RECEIPT_SECRET_SERVICE) ?? "").trim();
  } catch {
    return { ok: false, reason: "keychain_unavailable" };
  }
  if (!endpoint || !secret) return { ok: false, reason: "receipt_not_configured" };

  try {
    const parsed = new URL(endpoint);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || !parsed.hostname) {
      return { ok: false, reason: "receipt_endpoint_invalid" };
    }
  } catch {
    return { ok: false, reason: "receipt_endpoint_invalid" };
  }

  return { ok: true, endpoint, secret };
}

function retryableStatus(status) {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

/**
 * Deliver one receipt with bounded retries. Delivery is best effort from the
 * backup job's point of view: a missing Vercel endpoint must leave the backup
 * successful while keeping the repair gate blocked until a receipt arrives.
 */
export async function publishReceipt(
  receipt,
  {
    keychainReader = keychain,
    env = process.env,
    fetchImpl = fetch,
    attempts = DEFAULT_ATTEMPTS,
    delayMs = DEFAULT_RETRY_DELAY_MS,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = {},
) {
  try {
    validateReceipt(receipt);
  } catch {
    return { ok: false, attempts: 0, reason: "invalid_receipt" };
  }

  const settings = readReceiptSettings(keychainReader, env);
  if (!settings.ok) return { ok: false, attempts: 0, reason: settings.reason };

  const tries = Number.isSafeInteger(attempts) && attempts > 0 ? attempts : DEFAULT_ATTEMPTS;
  const retryDelay = Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : DEFAULT_RETRY_DELAY_MS;
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  let reason = "network_error";
  let status;
  let attemptsMade = 0;

  for (let attempt = 1; attempt <= tries; attempt += 1) {
    attemptsMade = attempt;
    try {
      const response = await fetchImpl(settings.endpoint, {
        method: "POST",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${settings.secret}`,
          "Content-Type": "application/json",
          "Idempotency-Key": receipt.runId,
        },
        body: JSON.stringify(receipt),
        signal: AbortSignal.timeout(timeout),
      });
      const responseStatus = Number(response?.status);
      status = Number.isInteger(responseStatus) ? responseStatus : undefined;
      if (response?.ok === true || (status >= 200 && status < 300)) {
        return { ok: true, attempts: attempt, ...(Number.isInteger(status) ? { status } : {}) };
      }
      reason = Number.isInteger(status) ? `http_${status}` : "invalid_response";
      if (!retryableStatus(status) || attempt === tries) break;
    } catch {
      reason = "network_error";
      status = undefined;
      if (attempt === tries) break;
    }
    await sleep(retryDelay);
  }

  return { ok: false, attempts: attemptsMade, reason, ...(Number.isInteger(status) ? { status } : {}) };
}
