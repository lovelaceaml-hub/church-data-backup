/**
 * A local run receipt for the Mac data job (plan D11): what ran and the
 * verification evidence, as set names, counts and file digests. Never a file
 * name or a path (Section 5 review): the receipt is refused if any "/"
 * appears anywhere in it. Kept in <MAC_BACKUP_DIR>/receipts, newest 90. The
 * LV Zion receipt endpoint is not used; it accepts only the church shape.
 */
import fs from "node:fs";
import path from "node:path";

const KEEP = 90;

export function buildReceipt({ runId, startedAt, finishedAt, summary, written, reasons }) {
  return {
    kind: "mac-data-backup-receipt",
    version: 2,
    runId,
    startedAt,
    finishedAt,
    ok: reasons.length === 0,
    reasons,
    sets: summary.sets.map((item) => ({
      name: item.name,
      destination: item.destination,
      state: item.state,
      code: item.code ?? null,
      degraded: Boolean(item.degraded),
    })),
    written: written.map((item) => ({ destination: item.destination, kind: item.kind, storedBytes: item.storedBytes, sha256: item.sha256 })),
    destinations: summary.destinations ?? [],
    seedingBytes: summary.seedingBytes,
  };
}

/** No path of any kind may appear in a receipt. */
export function receiptHasNoPaths(receipt) {
  return !JSON.stringify(receipt).includes("/");
}

export function writeReceipt(dir, receipt) {
  if (!receiptHasNoPaths(receipt)) throw Object.assign(new Error("a receipt may not contain a path"), { code: "RECEIPT_PATH" });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `receipt-${receipt.runId}.json`);
  fs.writeFileSync(file, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  const all = fs.readdirSync(dir).filter((name) => /^receipt-.*\.json$/.test(name)).sort();
  for (const old of all.slice(0, Math.max(0, all.length - KEEP))) fs.rmSync(path.join(dir, old), { force: true });
  return file;
}

export function latestReceipt(dir) {
  try {
    const all = fs.readdirSync(dir).filter((name) => /^receipt-.*\.json$/.test(name)).sort();
    return all.length ? JSON.parse(fs.readFileSync(path.join(dir, all.at(-1)), "utf8")) : null;
  } catch {
    return null;
  }
}
