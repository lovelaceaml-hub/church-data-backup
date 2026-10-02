# Church Data Backup handoff

## Current state

**Next work (planned 2026-10-02, not started):** a second nightly job in this project that backs up the Mac's local-only data to Google Drive, with work data going only to Work/OptimuMedicine. Plan, critique findings and Build log: [PLAN-mac-data-backup.md](PLAN-mac-data-backup.md). The church job below is unchanged until that plan's sections run.

`com.anthony.church-data-backup` runs every night at 3:30 AM. It creates encrypted local backups, promotes Sundays to weekly copies, and synchronizes every retained `.enc` file to the configured Google Drive folder.

Section 11 changed the offsite leg from best-effort per-file copies to a complete verified sync. If Drive is unmounted, the job retries three times, records a failed heartbeat, exits non-zero so Watchman alerts Anthony, preserves the new local encrypted files, and pauses local rotation. The next successful run catches up all retained encrypted files before rotation resumes.

Section 1 of the LV Zion Entry repair gate adds a privacy-safe receipt publisher. After every source succeeds and the complete encrypted offsite sync is verified, the job hashes the encrypted `supabase-preaching` file and POSTs aggregate counts, timing, the encrypted-file digest, and offsite verification evidence to the internal app endpoint. The endpoint URL and bearer secret are read only from the account-scoped macOS Keychain entries `church-backup-receipt-endpoint` and `church-backup-receipt-secret-v1`; their values never enter source control, logs, tests, or the browser. Delivery uses the receipt run ID as the idempotency key and retries transient failures, while a missing endpoint leaves the backup job's local/offsite result intact and keeps the repair gate blocked.

A per-file retry was added on 2026-09-01, outside the Section 11 plan, at Anthony's direct request after a fleet review. On 31 August and 1 September the 03:30 run reported five files failing with `Unknown system error -11` while the mount was present and signed in. Checked afterwards, all 136 encrypted backups were on Drive at matching sizes and read back cleanly, so nothing had been lost: the File Provider mount had not finished materializing those paths when the sync read them, and caught up minutes later. Because the sync never returned success, local rotation stayed paused and no receipt was emitted, so 136 files and 915 MB accumulated locally for no reason.

Each file is now attempted up to three times with a growing backoff, but only when the error is a busy-mount code (`EAGAIN`, `EBUSY`, `EDEADLK`, `EINTR`, `EIO`, `ENOTCONN`, `ETIMEDOUT`, or an unmapped `Unknown system error -N`). A damaged file or a digest mismatch still fails on the first attempt, and recoveries are counted in a `recovered` field rather than hidden. Attempts and backoff are tunable with `CHURCH_BACKUP_OFFSITE_FILE_ATTEMPTS` and `CHURCH_BACKUP_OFFSITE_FILE_BACKOFF_MS`. **A missing or signed-out Drive mount is unchanged**: it is still checked before any file work and still throws `DRIVE_UNAVAILABLE`, because the project contract treats an absent mount as a real redundancy failure. Verified against the live mount after the change: 136 verified, 0 copied, 0 recovered.

Full backup invocations re-enter under macOS's kernel-backed `/usr/bin/lockf` lock in the backup directory, so a scheduled run and a manual run cannot overwrite the same daily encrypted path concurrently. A second run waits for the first, and the kernel releases the lock if a process dies; the coordination file is retained only as a lock anchor. Receipt delivery reports the number of attempts actually made and the terminal HTTP/network reason.

## 2026-09-10 Workflow Prune, doubling backoff and a post-loop re-check

The transient busy-mount code set is unchanged: `EAGAIN`, `EBUSY`, `EDEADLK`, `EINTR`, `EIO`, `ENOTCONN`, `ETIMEDOUT`, plus the unmapped `Unknown system error -N` case, which is how Node reports errno -11 from the Drive mount. The default backoff now doubles from 2 seconds up to three retries (2, 4, 8 seconds) instead of growing linearly from 1 second, still tunable with the same two env vars.

After the per-file loop finishes, each file still in `failures` gets one more `filesMatch` check against the real target before the run is scored. A late match (the mount finished materializing the file after its own retries were exhausted) is moved to `verified` and does not count as a failure. The thrown `OFFSITE_FILE_FAILURE` shape, `error.partial`, and the caller's pause/receipt behavior for a genuine failure are unchanged; see `test/offsite-retry.test.mjs`.

## Verify

```bash
cd /Users/anthony/Projects/church-data-backup
npm test
npm run backup:dry
npm run test:receipt
```

Tests use temporary directories and synthetic encrypted-looking bytes. They do not read live church records or credentials. The dry run is read-only; in the current review shell it reports the unavailable Firebase CLI login and the two not-yet-configured Supabase sources without writing a backup or Keychain value.

## Privacy and rollback

Source records, encrypted backups, heartbeat details, and Keychain values remain outside Git. Reverting the Section 1 commit removes receipt publication but does not delete any local or Drive backup file. Reverting the Section 11 commit restores the prior offsite behavior; it does not delete any local or Drive backup file created while the new sync was active.

## 2026-09-07 Mother's Love retention boundary

The Supabase dump now supports the new `mothers_love` namespace in the shared database. It records row contents only for the exact `mothers_love.daily_aggregates` and `mothers_love.settings` tables. Every other table in that schema is recorded in the skipped list before any row query is attempted, so campaign recognitions, submissions, events, receipts, and future private tables do not enter a backup. Existing `public` and `auth` behavior is unchanged, including retention of account rows and exclusion of live session rows.

DDL metadata remains captured for the namespace because it contains table structure and no row contents. The new policy was verified with synthetic tagged SQL mocks only. No real backup, provider, credential, or campaign record was accessed or changed.

## 2026-09-22 Offsite verification ledger, rotating slice, and rotation guard

A verification ledger is maintained beside local backups at `/Users/anthony/Backups/church-data/.offsite-verified.json` (overridable via `CHURCH_BACKUP_VERIFIED_LEDGER` or `ledgerPath`). Each row stores the file name, size, SHA-256 digest, the Google Drive copy's mtime at verification time, and a verified-at timestamp. A ledger row may only ever be written from a genuine read of the destination file on Google Drive, never from source hashes or intermediate local buffers.

To prevent background read bursts while guaranteeing ongoing verification:
1. Nightly rotating read slice: instead of reading all offsite files at once, each nightly run picks at most `CHURCH_BACKUP_VERIFY_SLICE` destination files to re-read (default 12). Files with no ledger row at all are prioritized first, followed by files with the oldest `verifiedAt`. Expired rows are also subject to this cap so bootstrap days do not recreate bulk bursts.
2. Rotation guard: local backup rotation runs only when `pending === 0` and every retained file's verification is within 30 days. While any file is pending initial verification or has a row older than 30 days, local rotation stays paused.
3. Honest receipt: backup receipts carry `verifiedByRead`, `verifiedByLedger`, and `pending` counts, and set `verified: false` whenever any file is pending offsite read.
4. Crash and concurrency safety: ledger updates are written atomically using temp-file fsync and rename, merging with the latest disk ledger state. Corrupt ledgers are treated as empty, and stale `*.tmp-*` files older than one day are swept on startup.
5. Deep verification: the manual `node scripts/backup.mjs --deep-verify` flag ignores the slice cap and re-reads all offsite files under the kernel lock.
6. Bounded post-loop re-check: bounded strictly to the handful of files that actually failed during their per-file copy attempts, catching late-landing writes from File Provider mounts without reading unfailed destinations outside the slice. Any read failure during this re-check (such as errno 11) leaves the file failed.

## 2026-09-22 Review round 1: incremental ledger persistence and heartbeat crash protection

1. Incremental ledger persistence: ledger rows are now persisted immediately to disk via `saveLedgerAtomic` after each individual successful read or copy (in Phase 1 copy, Phase 2 re-copy, Phase 2 read match, and post-loop re-check). If a later read hangs or the job is terminated mid-slice, all previously verified files in that run remain safely recorded on disk, preventing starvation and allowing bootstrap convergence across runs.
2. Pre-offsite heartbeat: an `ok: false` heartbeat line (`"offsite phase started"`) is written immediately before the offsite phase begins. If the offsite leg encounters a kernel-level hang or unexpected stall, Watchman sees a visible failed run rather than silent disappearance. The completion heartbeat overwrites this line upon completion.
3. Fatal error handlers: `process.on('uncaughtException')` and `process.on('unhandledRejection')` handlers write an `ok: false` heartbeat recording only the error type name (never messages, paths, or file names, avoiding credential or private data leakage) and exit non-zero.
4. Hard offsite timeout: the offsite phase is wrapped in a hard timeout defaulting to 30 minutes, overridable by `CHURCH_BACKUP_OFFSITE_TIMEOUT_MS`. On timeout, the job writes an `ok: false` heartbeat (`"offsite phase timed out"`), leaves rotation paused, and exits non-zero.
