# Church Data Backup project contract

This project protects Anthony's church and Personal Plaud data with encrypted local and Google Drive copies. Treat all source data and backup contents as private; inspect metadata and test fixtures, never live records.

- Active implementation plan: `/Users/anthony/.claude/plans/i-m-having-codex-take-memoized-ritchie.md`, Section 11 only.
- Credentials and the encryption passphrase remain in macOS Keychain or provider-managed stores and never enter Git, logs, tests, or documentation.
- Only `.enc` files may leave the Mac. Never write plaintext snapshots to disk.
- A missing Drive mount is a real redundancy failure: retry, report failure, preserve the local copy, and pause local rotation until offsite sync catches up: every file has been read back from the destination at least once, and no file's last read is older than 30 days.
- Verify with `npm test`, `npm run backup:dry`, and the documented isolated offsite test. Do not run a destructive restore against live databases.
- Keep `/Users/anthony/Projects/church-data-backup/docs/HANDOFF.md` current when backup behavior changes.
