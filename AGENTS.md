# Church Data Backup

Nightly encrypted backups of Anthony's church app databases and his Personal Plaud data, kept on this Mac at `/Users/anthony/Backups/church-data/` and copied to Google Drive. The LaunchAgent `com.anthony.church-data-backup` runs it at 3:30 AM; there is no website. Private repo: https://github.com/lovelaceaml-hub/church-data-backup
Current status and next steps: docs/HANDOFF.md

## Read first
- README.md
- docs/HANDOFF.md
- docs/RESTORE-REHEARSAL.md
- scripts/restore.mjs (its header explains the restore guards)

## Check your work
- `npm test`
- `npm run test:receipt`
- `npm run backup:dry` (read-only: checks every source is reachable and writes nothing)

## Rules for this project
- Treat all source data and backup contents as private. Inspect metadata and test fixtures, never live records.
- Only `.enc` files may leave the Mac. Never write plaintext snapshots to disk, and never let a backup, dump or credential into this repo.
- The encryption passphrase is the Keychain item `church-backup-passphrase`; the receipt endpoint and secret are `church-backup-receipt-endpoint` and `church-backup-receipt-secret-v1`. Their values never go into Git, logs, tests or docs.
- A missing or signed-out Drive mount is a real redundancy failure: retry, report the failure, keep the local copy, and pause local rotation until the offsite sync catches up (every file read back from Drive at least once, and no file's last read older than 30 days).
- A row in the offsite verification ledger (`/Users/anthony/Backups/church-data/.offsite-verified.json`) may only come from a genuine read of the file on Drive. The ledger decides when local copies get deleted.
- Never run a destructive restore against a live database. Use `node scripts/restore.mjs <file> --rehearse`; the `--overwrite-live` path is for Anthony to decide.
- Tests must never touch the live backup folder, the Drive mirror or the ledger. A test that could reach those paths imports `test/_isolate.mjs` before `scripts/lib.mjs`.
- `scripts/install.sh` replaces and reloads the live nightly LaunchAgent. Use it only when the job itself needs reinstalling.
