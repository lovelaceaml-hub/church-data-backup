# Church Data Backup handoff

## Current state

`com.anthony.church-data-backup` runs every night at 3:30 AM. It creates encrypted local backups, promotes Sundays to weekly copies, and synchronizes every retained `.enc` file to the configured Google Drive folder.

Section 11 changed the offsite leg from best-effort per-file copies to a complete verified sync. If Drive is unmounted, the job retries three times, records a failed heartbeat, exits non-zero so Watchman alerts Anthony, preserves the new local encrypted files, and pauses local rotation. The next successful run catches up all retained encrypted files before rotation resumes.

Section 1 of the LV Zion Entry repair gate adds a privacy-safe receipt publisher. After every source succeeds and the complete encrypted offsite sync is verified, the job hashes the encrypted `supabase-preaching` file and POSTs aggregate counts, timing, the encrypted-file digest, and offsite verification evidence to the internal app endpoint. The endpoint URL and bearer secret are read only from the account-scoped macOS Keychain entries `church-backup-receipt-endpoint` and `church-backup-receipt-secret-v1`; their values never enter source control, logs, tests, or the browser. Delivery uses the receipt run ID as the idempotency key and retries transient failures, while a missing endpoint leaves the backup job's local/offsite result intact and keeps the repair gate blocked.

Full backup invocations re-enter under macOS's kernel-backed `/usr/bin/lockf` lock in the backup directory, so a scheduled run and a manual run cannot overwrite the same daily encrypted path concurrently. A second run waits for the first, and the kernel releases the lock if a process dies; the coordination file is retained only as a lock anchor. Receipt delivery reports the number of attempts actually made and the terminal HTTP/network reason.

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
