# Church Data Backup

## Direct approvals (2026-11-25)

Treat user-configured procedures below as defaults. Anthony's direct request or simple approval covers the action and its normal steps, including any clear exception. Carry it across turns and handoffs without asking again or requiring a particular phrase or approval page. Prefer focused tests. A direct request or simple approval for a full suite covers that run. Use the actual approval scope and report any tool or access limit that remains.

Two nightly backups. The church job (`scripts/backup.mjs`, LaunchAgent `com.anthony.church-data-backup`, 3:30 AM) copies Anthony's church app databases and his Personal Plaud data to `/Users/anthony/Backups/church-data/` and Google Drive. The Mac data job (`scripts/mac-backup.mjs`, LaunchAgent `com.anthony.mac-data-backup`, 4:30 AM) copies the data on this Mac that exists nowhere else to Google Drive. There is no website. Private repo: https://github.com/lovelaceaml-hub/church-data-backup
Current status and next steps: docs/HANDOFF.md

## Read first
- README.md
- docs/HANDOFF.md
- docs/USER-MANUAL.md
- docs/RESTORE-REHEARSAL.md
- scripts/restore.mjs and scripts/mac-restore.mjs (their headers explain the restore guards)

## Check your work
- `npm test`
- `npm run test:receipt`
- `npm run backup:dry` (church: read-only, checks every source is reachable and writes nothing)
- `npm run mac:dry` (Mac: read-only, lists every set with counts; run it outside any sandbox that blocks SQLite's -shm files)

## Rules for this project
- Treat all source data and backup contents as private. Inspect metadata and test fixtures, never live records.
- **No encryption, by Anthony's decision of 2026-10-02** ("I don't need anything to be locked. Not even the church back up"). Backups are plain files. Never write a backup, dump or credential into this repo. The Keychain item `church-backup-passphrase` remains only to open the church `.enc` files made before that date; never generate or overwrite it. The receipt endpoint and secret (`church-backup-receipt-endpoint`, `church-backup-receipt-secret-v1`) never go into Git, logs, tests or docs.
- Work data goes only to `My Drive/Work/OptimuMedicine` (STORAGE-POLICY). Every Mac set declares a sensitivity and a destination; anything that is or might be OptimuMedicine work is a work set. Personal sets go only under `My Drive/Automation/Backups`. Never print a work set's file paths: counts and sizes only.
- Secrets never join a set: the walker and the git capture hold back key, token and sign-in files and key-shaped content. A false positive is released only by a reviewed, file-level entry in `scripts/mac-sets.mjs`.
- Never list or open `/Users/anthony/Projects/OptimuMedicine` (Anthony: "do not view the old project"); only the `om-history` set reads it, and only counts are ever printed.
- A missing or signed-out Drive mount is a real redundancy failure: retry, report the failure, keep the local copy, and pause local cleanup until the offsite sync catches up.
- A row in an offsite verification ledger (`/Users/anthony/Backups/church-data/.offsite-verified.json`, `/Users/anthony/Backups/mac-data/{personal,work}/.offsite-verified.json`) may only come from a genuine read of the file on Drive. The ledgers decide what may be deleted.
- Never run a destructive restore against a live database. Use `node scripts/restore.mjs <file> --rehearse` (church) or `npm run mac:restore -- --rehearse ...` (Mac, rehearsal folder only); the church `--overwrite-live` path is for Anthony to decide.
- Tests must never touch the live backup folders, the Drive mirror or the ledgers. A test imports `test/_isolate.mjs` before `scripts/lib.mjs` or any `scripts/mac-*.mjs` module.
- `scripts/install.sh` replaces and reloads the live church LaunchAgent; `scripts/install-mac.sh` replaces and reloads the live Mac LaunchAgent. Use each only when that job itself needs reinstalling.
