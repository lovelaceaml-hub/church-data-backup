#!/usr/bin/env node
/**
 * The church job's offsite sync, run as a child process so the parent can
 * kill it at its deadline.
 *
 * syncOffsiteOnce reads and copies synchronously. When a Google Drive read
 * stalls (the 2026-09-22 failure), a timer in the same process never gets to
 * run, so `withTimeout(syncOffsite())` could not fire during the first attempt
 * (Noticed item 1 in docs/PLAN-mac-data-backup.md). A separate process can be
 * killed whatever it is blocked on.
 *
 *   node scripts/offsite-child.mjs [--deep-verify]
 *
 * Prints one `@@CHILD_RESULT <json>` line with the syncOffsite result. All
 * paths come from the same CHURCH_BACKUP_* environment as backup.mjs.
 */
import { reportChildResult, syncOffsite } from "./lib.mjs";

try {
  const result = await syncOffsite({ deepVerify: process.argv.includes("--deep-verify") });
  reportChildResult(result);
  process.exit(0);
} catch (error) {
  reportChildResult({
    ok: false,
    attempts: 0,
    error: `${error?.code ?? error?.name ?? "Error"}: ${String(error?.message ?? "offsite child failed").slice(0, 160)}`,
  });
  process.exit(1);
}
