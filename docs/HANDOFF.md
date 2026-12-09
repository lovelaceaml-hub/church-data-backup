# Church Data Backup handoff

## Mother's Love recognitions join the backup (2026-11-11)

Anthony's decision of 2026-11-11: the campaign's lasting records are backed up with the rest of the church data, in the same files and the same Drive folder, sender names included. Reason: since 2026-09-24 the campaign keeps every recognition forever (mothers-love Plan 18), but the rule of 2026-09-07 below still left them out because they were temporary when it was written.

- The rule is `shouldSkipTableRows` in `scripts/supabase.mjs`, shared by the JSON pass and the cloud job's `pg_dump`. In the `mothers_love` schema only four short-lived tables are skipped now: `idempotency_keys`, `rate_limits`, `display_events`, `display_sessions`. Every other table is kept, including any table added later.
- Read-only check against the live database on 2026-11-11 with the new rule (counts only): 14 `mothers_love` tables kept with no read error; 465 recognitions (460 published, 4 held, 1 hidden), 1,138 expression selections, 3,253 hearts, of which the 3,249 on published recognitions equal the live likes total at that minute.
- Restore rehearsal the same day: that extract went through `node scripts/restore.mjs <file> --rehearse` into a throwaway PostgreSQL 16 cluster on this Mac (127.0.0.1 only): MATCH, 14 tables, every count equal. The extract and the cluster were deleted afterwards. Details in [RESTORE-REHEARSAL.md](RESTORE-REHEARSAL.md).
- Tests: `test/campaign-retention.test.mjs`, `test/pgdump.test.mjs` and `test/cloud-backup.test.mjs` pass (26 tests). `test/pg-integration.test.mjs` was updated to the new rule but not run to green: in an agent shell its local cluster does not start, on this branch and on `main` alike (PostgreSQL stops with "postmaster became multithreaded during startup" unless `LC_ALL` is set).
- The full `npm test` suite was not run (it needs Anthony's approval for the run).
- Live since 2026-11-11: Anthony merged pull request 6 (merge `e41c489`) and `main` was pulled into this folder, which the nightly job runs from. One real run through the installed job at 12:44 PM (`launchctl kickstart`) finished 7 of 7 sources, Drive verified, receipt delivered: `supabase-preaching` went from 579 tables and 14,831 rows (98 skipped) at 3:30 AM to 591 tables and 20,184 rows (86 skipped). In the new `daily-2026-11-11-supabase-preaching.json`, counted without printing a row: 14 `mothers_love` tables, 465 recognitions (460 published, 4 held, 1 hidden), 1,138 expression selections, 3,253 hearts; only the four short-lived tables are skipped. The Drive copy has the same sha256 as the Mac copy.
- The mothers-love `AGENTS.md` still says "The shared backup excludes campaign personal rows". That line is out of date since this change; agent files there stay in review, so it is flagged in that project's handoff, not edited.

## The cloud job no longer refuses the main database (2026-11-11)

Anthony asked for the cloud copy to be fixed (2026-11-11, "Do all 9", item 3: backups depend on the Mac being on at 3:30 AM). The last cloud run (a dry run on 2026-11-04) read all four Firestore databases and the LV Zion app database, and failed on `supabase-preaching` with "4 custom role(s) present; pg_dump cannot capture roles": the campaign and the other apps there use their own database roles. The code now records those roles (see the pg_dump note below) instead of refusing. Tests: `test/pgdump.test.mjs`, `test/cloud-backup.test.mjs`, `test/rehearse.test.mjs` and `test/campaign-retention.test.mjs` pass (39 tests). Proven on 2026-11-12 after Anthony merged pull request 8: the cloud dry run (run 43173697782, `dry_run=true`, read and count only) finished green for the first time, 6 of 6 sources: the four Firestore databases, `supabase-preaching` (591 tables, 20,197 rows, 86 skipped by policy, 14 app schemas, 4 custom roles recorded) and `supabase-lvzion`. Not proven yet: the rehearsal's role step (it needs the Drive copy). Still missing before the cloud copy can run at all: the Google Drive sign-in, step 3 of [CLOUD-SWITCH.md](CLOUD-SWITCH.md), which needs Anthony at the Mac.

## Why both Mac jobs failed at the Drive step (found 2026-11-03)

Jobs started by launchd cannot open a Drive file stored online only: the read fails with `Unknown system error -11` (EDEADLK), because macOS turns off downloading dataless files for them. The same read works from a terminal, which is why it looked random. Tested under launchd with one-off jobs: failed with default settings, with `Nice`, with `LowPriorityIO` and with `ProcessType Interactive`; worked after `setiopolicy_np` switched downloads on for the process. Both plists now start through `~/Automation/launchers/allow-drive-downloads.py`, and the setting carries over to node and its child processes.

## Cloud church backup (GitHub Actions), built 2026-10-06, in shadow until cutover

The church databases move off the Mac (spec: Phase 2 plan P2-B, sections A, B, C, F, G).
Personal Plaud stays on the Mac church job, with exactly today's destination and behavior.

| Piece | Where | What it does |
|---|---|---|
| Nightly backup | `.github/workflows/cloud-backup.yml` (manual only since 2026-11-04; the 10:23 UTC schedule comes back at cutover, CLOUD-SWITCH.md), `scripts/cloud-backup.mjs` | 4 Firestore databases (keyless, read-only identity) + Supabase `lv-preaching` (JSON snapshot, `pg_dump` app schemas with data, `pg_dump` auth/storage/cron data only) to the app-created Drive folder `church-data (cloud)`; each file verified against Drive's size, md5 and sha256; manifest last; retention 14 daily, 8 weekly, 12 monthly, 14 on-demand (trash only, green nights only); folder sharing check; receipt when `RECEIPT=on`; beat `church-cloud-backup` |
| Drive by API | `scripts/drive-api.mjs` | `drive.file` refresh token (one OAuth client, shared with browser-shield); resumable chunked upload; never deletes, only trashes |
| Postgres dumps | `scripts/pgdump.mjs` | `docker run postgres:17`; schema lists from the catalog each night; the Mother's Love row rule is `shouldSkipTableRows`; records each custom role's definition in the manifest (never a password) and fails red only on a custom role without one, or a pg_dump older than the server; records catalog counts and triggers on auth/storage tables in the manifest |
| Restore rehearsal | `.github/workflows/restore-rehearsal.yml` (manual only since 2026-11-04; monthly on the 1st at 11:41 UTC from cutover), `scripts/rehearse-cloud.mjs`, `scripts/rehearse-firestore.mjs` | newest manifest from Drive (sha256 checked), both dumps into a local Supabase stack, the JSON snapshot through `restore.mjs`, Firestore into the local emulator; counts only; beat `church-backup-rehearsal` |
| Firestore identity | `ops/cloud-shell/backup-reader-wif.sh` | SA `church-backup-reader@lv-zion-duties` (`roles/datastore.viewer` on the 4 projects), WIF pool `github` (shared), provider `church-data-backup` limited to this repo on `refs/heads/main` |
| Consent helper | `scripts/oauth-consent.mjs` | one loopback sign-in on the Mac; writes the Drive secrets into GitHub for church-data-backup and browser-shield through `gh secret set` stdin, printing none |

Repository secrets: `SUPABASE_DB_URL_PREACHING` (Session pooler, port 5432), `GDRIVE_CLIENT_ID`, `GDRIVE_CLIENT_SECRET`, `GDRIVE_REFRESH_TOKEN`, `LV_ZION_BACKUP_RECEIPT_ENDPOINT`, `LV_ZION_BACKUP_RECEIPT_SECRET`, `OPS_BEAT_URL`, `OPS_TOKEN_CLOUD`, `NTFY_TOPIC` (optional), later `SUPABASE_DB_URL_LVZION` (the new LV Zion app; skipped until set). Repository variables: `GCP_WIF_PROVIDER`, `GCP_BACKUP_SA`, `GDRIVE_FOLDER_ID`, `GDRIVE_OWNER_EMAIL` (optional, makes the sharing check name the owner), `CLOUD_BACKUP_RECEIPT` (`off` during shadow nights, `on` from cutover).

Plain files, by Anthony's decision of 2026-10-02. Compensating controls: the folder sharing check fails the run if the folder gains any permission besides its owner; `drive.file` lets the token touch only files this app created; nothing goes to GitHub artifacts, caches or logs except counts. Plaintext exists only in a mode-700 temp folder on the runner during the job.

### Backup now (replaces `launchctl kickstart` for the receipt)

An Entry repair or a production migration needs a receipt less than 30 minutes old. From cutover:

- GitHub (web or mobile app): repository church-data-backup, Actions, "Cloud church backup", Run workflow, receipt **on**, Run.
- Or from a terminal: `gh workflow run cloud-backup.yml -R lovelaceaml-hub/church-data-backup -f receipt=on`

The receipt reaches the LV Zion app about 4 minutes later (the admin panel's "Refresh receipt status" shows it). Start the repair or migration within 30 minutes. On-demand runs are tagged `adhoc`, so they never push a nightly, weekly or monthly copy out of retention. Until cutover, the Mac job still sends the receipt and `launchctl kickstart -k gui/$(id -u)/com.anthony.church-data-backup` still works.

### Mac church job: plaud-only mode

`scripts/backup.mjs` reads `CHURCH_BACKUP_SOURCES` or `config.local.json` at the repository root (gitignored, so `git pull` and `scripts/install.sh` never reset it):

- `all` (default, today): Firestore + Supabase + Personal Plaud, receipt from the Mac.
- `plaud-only` (from cutover day): Personal Plaud only, to the same `~/Backups/church-data` and Drive `Automation/Backups/church-data`, same rotation, ledger and offsite sync. Firestore and Supabase are skipped with one log line, and the Mac sends no receipt (the cloud job does). An unknown value backs up everything and turns the night red.

Cutover (lead runs, exact commands in the lane's MAC-STEPS file): after 3 to 4 green shadow nights, set `CLOUD_BACKUP_RECEIPT=on`, prove one on-demand receipt, then `printf '{"sources":"plaud-only"}\n' > config.local.json` on the Mac. Rollback: delete `config.local.json` (the next night backs up everything again) and set `CLOUD_BACKUP_RECEIPT=off`.

### Commands

```bash
npm run cloud:dry          # read and count only (needs the cloud secrets in the environment)
npm run test:pg            # opt-in end-to-end test against a throwaway local Postgres (PG_LOCAL_BIN)
gh workflow run cloud-backup.yml -R lovelaceaml-hub/church-data-backup -f dry_run=true
gh workflow run restore-rehearsal.yml -R lovelaceaml-hub/church-data-backup
gh workflow run restore-rehearsal.yml -R lovelaceaml-hub/church-data-backup -f self_test_mismatch=true   # must end red
```

### Rollback

Disable the workflow (`gh workflow disable cloud-backup.yml`); the Mac job in `all` mode is unchanged and still sends the receipt. Copies already in Drive stay (trash only). Remove the identity with `gcloud iam service-accounts delete church-backup-reader@lv-zion-duties.iam.gserviceaccount.com` and the provider with `gcloud iam workload-identity-pools providers delete church-data-backup --workload-identity-pool github --location global --project lv-zion-duties` (leave the shared pool). Revoke the Drive app at myaccount.google.com/permissions (this also stops browser-shield's archive).

### Known limits

- `pg_dump` cannot capture roles without superuser. Since 2026-11-11 the run records each custom role as the statements that recreate it (`roleDefinitions` in the manifest: attributes, settings and memberships from `pg_roles`, never a password) and the rehearsal recreates them before it loads the dumps. After a real restore, set each login role's password again by hand. The run fails red only if a custom role has no recorded definition.
- Triggers on `auth`/`storage` tables are in neither dump; their definitions are in the manifest and the rehearsal recreates them.
- The rehearsal never loads `cron.job` rows (they would run); it counts them from the dump.
- An `--overwrite-live` restore and a restore into a real Supabase project are not rehearsed (spec C).
- `lv-zion-service` is not backed up (open question 8 in the spec).
## 2026-10-07: seventh church source, the new LV Zion App database

`scripts/backup.mjs` now lists `supabase-lvzion` (Supabase project `lv-zion-app`, ref `xccetvzppouwrlsmiapt`, Keychain entry `church-backup-db-url-lv-zion-app`, session pooler string). Added by Section 1 of the LV Zion App first-release plan (`/Users/anthony/LV Zion App/docs/PLAN-FIRST-RELEASE.md`). The receipt logic is unchanged: it still keys on `supabase-preaching`. Expect the nightly heartbeat to read 7 of 7 from the night of October 7 onward. The cloud job's optional source `supabase-lvzion` now carries the same project ref; its GitHub secret `SUPABASE_DB_URL_LVZION` is still unset (the cloud job skips the source with a log line until the cloud-backup lane or Anthony sets it from the Keychain item, never pasted). In both jobs a pending or failing `supabase-lvzion` turns the night red but never withholds the old app's receipt (`RECEIPT_NON_GATING_SOURCES` on the Mac, `receipt: false` in `sources.mjs` for the cloud job, each with a test). Known limit: a Drive upload failure of only the new source's files still withholds the receipt in both jobs (`offsite:` on the Mac, `upload supabase-lvzion` in the cloud job). Every Supabase read now requires TLS (`ssl: "require"` in `scripts/supabase.mjs`); the new project enforces it server-side.

## Current state (2026-10-02)

Two nightly LaunchAgents run from `/Users/anthony/Projects/church-data-backup` (branch `main`):

| Job | When | Script | Writes |
|---|---|---|---|
| `com.anthony.church-data-backup` | 3:30 AM | `scripts/backup.mjs` | `~/Backups/church-data/` and Drive `Automation/Backups/church-data` |
| `com.anthony.mac-data-backup` | 4:30 AM | `scripts/mac-backup.mjs` (Drive work in `scripts/mac-offsite.mjs`) | `~/Backups/mac-data/{personal,work}/` staging, Drive `Automation/Backups/mac-data` and `Work/OptimuMedicine/Backups/mac-work-data` |

**No encryption, by Anthony's decision of 2026-10-02.** Both jobs write plain files from that date. The church `.enc` files made earlier stay as they are; `npm run verify` and `scripts/restore.mjs` open them with the Keychain item `church-backup-passphrase`, which must never be generated or overwritten (`passphrase()` refuses unless `CHURCH_BACKUP_ALLOW_NEW_PASSPHRASE=1` and no backup exists anywhere).

The Mac job went live on 2026-10-02: first run under launchd 23 of 23 sets green, `mac:verify -- --offsite 3` 48 verified 0 failed, one restore rehearsal per kind matched exactly (docs/RESTORE-REHEARSAL.md). Plan, critique findings, reviews and Build log: [PLAN-mac-data-backup.md](PLAN-mac-data-backup.md); run record: `docs/runs/2026-10-02-mac-data-backup/`.

Changes to the church job that shipped with it: the Drive sync runs in a killable child process (`scripts/offsite-child.mjs`); the lock wait is bounded (`CHURCH_BACKUP_LOCK_WAIT_SECONDS`, default 2 hours, then a red "backup lock busy" heartbeat); `passphrase()` never generates once backups exist; plain `.json` and `.sqlite` output; rotation keeps 14 + 8 across plain and older `.enc` copies together. The LV Zion receipt wire format is unchanged.

### Mac job in one page

- Catalog: `scripts/mac-sets.mjs` (every set has a destination and a sensitivity; work and mixed sets go only to Work/OptimuMedicine). Answer-gated and off until Section 9: `mlw-renders` (Q4), `ai-chat-history` (Q2), `personal-plaud-db` (Q6).
- Snapshots (`scripts/mac-snapshot.mjs`): tar (Node-written pax stream with re-reads of files that change mid-read), sqlite (`VACUUM INTO`), git (monthly full-history anchor, nightly bundles built on it; restore needs neither GitHub nor the live repo). Names `mac-<UTC ms stamp>-<set>[.m<month>].<ext>` plus `.manifest.json`.
- Mirror sets (`scripts/mac-mirror.mjs`): media copied to Drive as ordinary files under `<destination>/<set>/<path>` (leading dot becomes `%2E`, `%` becomes `%25`).
- Retention: nightly 14 daily + 8 weekly, weekly 8, month partitions 2, static seeds and the last three git anchors pinned. Pruning needs every newer copy and its manifest proven (ledger row from a genuine read that still matches Drive, uploaded per File Provider) and re-hashes the newest copy and manifest. It stops when `state.json` is damaged or lost (`pruneBlocked`, red until recovered) or the clock reads earlier than a previous run.
- Red heartbeat when: a set fails; a destination sync fails or times out; the lock is busy; a file is not uploaded 48 hours after its copy; a Drive re-read mismatches or finds a file missing; any copy unread for 120 days; weekly work skipped for disk 3 nights running; a file changes during every read 3 nights running; a tar set shrinks over 30 percent (pruning then pauses 30 days); free space under 12 GB. Seeding alone stays green.
- Known and tolerated: 4 folders inside `NEW OPTIMUMEDICINE` are dataless cloud placeholders nothing can open (`placeholderAllowance: 4` on `om-workspace`; a fifth fails the set).

### Commands

```bash
cd /Users/anthony/Projects/church-data-backup
npm test && npm run test:receipt
npm run backup:dry      # church, read-only
npm run mac:dry         # Mac, read-only (run outside any sandbox that blocks SQLite -shm files)
npm run mac:status      # last Mac heartbeat and receipt
npm run mac:verify -- --offsite 3
npm run mac:restore -- --rehearse <snapshot>           # rehearsal folder only
npm run mac:restore -- --clean-rehearsal
launchctl kickstart -k gui/$(id -u)/com.anthony.mac-data-backup
# church receipt run: the Cloud church backup workflow from cutover (see "Backup now" above)
```

Settings (environment): `MAC_BACKUP_UPLOAD_BUDGET_MB` (4096), `MAC_BACKUP_MIN_FREE_GB` (25), `MAC_BACKUP_HARD_FLOOR_GB` (12), `MAC_BACKUP_SET_TIMEOUT_MS` (30 min), `MAC_BACKUP_OFFSITE_TIMEOUT_MS` (60 min), `MAC_BACKUP_LOCK_WAIT_SECONDS` (3600), `MAC_BACKUP_DEADLINE` (07:30 local), `MAC_BACKUP_VERIFY_SLICE` (12), `MAC_BACKUP_REVERIFY_MAX_BYTES` (2 GiB), `MAC_BACKUP_DEEP_MAX_GB` (100), `MAC_BACKUP_ENABLE` (answer gates for one run). Paths for tests: `MAC_BACKUP_DIR`, `MAC_BACKUP_HOME`, `MAC_BACKUP_OFFSITE_ROOT`, `MAC_BACKUP_PERSONAL_OFFSITE`, `MAC_BACKUP_WORK_OFFSITE`, `MAC_BACKUP_HEARTBEAT`, `MAC_BACKUP_LOCK_FILE`. `MAC_BACKUP_TEST_*` hooks work only with a synthetic `MAC_BACKUP_HOME`.

### Rollback

- Mac job: `launchctl bootout gui/$(id -u)/com.anthony.mac-data-backup`, then remove `~/Library/LaunchAgents/com.anthony.mac-data-backup.plist`. The church job is unaffected. Copies already on Drive stay; removing them needs Anthony's approval.
- Everything back to before this plan: roll back the Mac job first (above), then return the project to commit 90801c3. Never do that while the Mac LaunchAgent is still installed, because its scripts would disappear under it.
- Only the church job's switch to plain files: have an agent revert the church parts of commit e38d746 (scripts/backup.mjs, verify.mjs, restore.mjs, receipt.mjs and the matching lib.mjs helpers) and run `npm test`. `bash scripts/install.sh` is not needed (the plist is unchanged).

### Still open

- Plan Section 7 step 9 (next morning: church heartbeat 6 of 6 with receipt delivered, Mac heartbeat ok, Watchman and fleet green) and Sections 9 and 10 (answer-gated sets after two green nights; completion gate after 7 nights). See the plan's Build log for the resume dates.

## History

### 2026-09 church job notes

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

## 2026-09-07 Mother's Love retention boundary (replaced on 2026-11-11, see the top of this file)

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
