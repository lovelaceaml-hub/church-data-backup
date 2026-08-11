# Church Data Backup handoff

## Current state

`com.anthony.church-data-backup` runs every night at 3:30 AM. It creates encrypted local backups, promotes Sundays to weekly copies, and synchronizes every retained `.enc` file to the configured Google Drive folder.

Section 11 changed the offsite leg from best-effort per-file copies to a complete verified sync. If Drive is unmounted, the job retries three times, records a failed heartbeat, exits non-zero so Watchman alerts Anthony, preserves the new local encrypted files, and pauses local rotation. The next successful run catches up all retained encrypted files before rotation resumes.

## Verify

```bash
cd /Users/anthony/Projects/church-data-backup
npm test
npm run backup:dry
```

Tests use temporary directories and synthetic encrypted-looking bytes. They do not read live church records or credentials.

## Privacy and rollback

Source records, encrypted backups, heartbeat details, and Keychain values remain outside Git. Reverting the Section 11 commit restores the prior code; it does not delete any local or Drive backup file created while the new sync was active.
