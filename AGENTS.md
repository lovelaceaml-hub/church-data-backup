# Church Data Backup

Shared defaults: `~/.claude/INSTRUCTIONS.md`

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
- Treat all source data and backup contents as private. Inspect metadata and test fixtures rather than live records.
- **No encryption, by Anthony's decision of 2026-10-02** ("I don't need anything to be locked. Not even the church back up"). Backups are plain files. Keep backups, dumps, and credentials out of this repo. Preserve the Keychain item `church-backup-passphrase` as-is to open church `.enc` files made before that date. Keep the receipt endpoint and secret (`church-backup-receipt-endpoint`, `church-backup-receipt-secret-v1`) out of Git, logs, tests, and docs.
- Work data goes to `My Drive/Work/OptimuMedicine` (STORAGE-POLICY). Every Mac set declares a sensitivity and a destination; anything that is or might be OptimuMedicine work is a work set. Personal sets go under `My Drive/Automation/Backups`. Print counts and sizes only for work sets rather than individual file paths.
- The walker and git capture exclude key, token, and sign-in files and key-shaped content; allow any false positive via a file-level entry in `scripts/mac-sets.mjs`.
- Leave `/Users/anthony/Projects/OptimuMedicine` to the `om-history` backup set, which prints counts only.
- A missing or signed-out Drive mount is a real redundancy failure: retry, report the failure, keep the local copy, and pause local cleanup until the offsite sync catches up.
- A row in an offsite verification ledger (`/Users/anthony/Backups/church-data/.offsite-verified.json`, `/Users/anthony/Backups/mac-data/{personal,work}/.offsite-verified.json`) comes from a genuine read of the file on Drive. The ledgers decide what can be cleaned up.
- Default to rehearsal restores using `node scripts/restore.mjs <file> --rehearse` (church) or `npm run mac:restore -- --rehearse ...` (Mac, rehearsal folder); use `--overwrite-live` when Anthony requests a live church restore.
- Keep tests isolated from live backup folders, the Drive mirror, and the ledgers by importing `test/_isolate.mjs` before `scripts/lib.mjs` or any `scripts/mac-*.mjs` module.
- `scripts/install.sh` replaces and reloads the live church LaunchAgent; `scripts/install-mac.sh` replaces and reloads the live Mac LaunchAgent. Use each when that job needs reinstalling.
