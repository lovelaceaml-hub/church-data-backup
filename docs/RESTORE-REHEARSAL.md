# Restore rehearsal — evidence the backups actually work

*An untested backup is worse than none, because it makes you feel safe. This is the test.*

## Mother's Love recognitions, rehearsed on 2026-11-11

The campaign's lasting tables joined the backup on this day (HANDOFF, top). Before the rule went into the nightly job, the same code read the live database once, read-only, and the `mothers_love` part of that snapshot was restored with `node scripts/restore.mjs <file> --rehearse` into a throwaway PostgreSQL 16 cluster on this Mac, listening on 127.0.0.1 only. No live database was written to.

| Table | Restored / in the copy |
|---|---|
| recognitions | 465 / 465 |
| recognition_expressions | 1,138 / 1,138 |
| recognition_reactions (hearts) | 3,253 / 3,253 |
| contribution_state | 465 / 465 |
| daily_aggregates | 51 / 51 |
| schema_migrations | 16 / 16 |
| color_polish_weekly_focus | 10 / 10 |
| devices | 2 / 2 |
| admin_memberships, color_polish_presentation, settings | 1 / 1 each |
| admin_audit, campaign_invitations, recognitions_archive | 0 / 0 each |

Result: MATCH, 14 tables. Cross-check: the 3,249 hearts on published recognitions in the copy equal the live site's likes total read at the same minute. Counts only were printed; the extract and the cluster were deleted afterwards.

The first real backup with the rule ran the same day at 12:44 PM through the installed nightly job: its `mothers_love` tables hold exactly the counts in this table, and the Drive copy's sha256 equals the Mac copy's.

## Cloud backup rehearsal (monthly, from the first green cloud night)

`.github/workflows/restore-rehearsal.yml` runs on the 1st of each month and on demand. It never
touches a live database and needs no write access anywhere:

1. Downloads the newest verified run manifest and its files from the Drive folder
   `church-data (cloud)` and checks every sha256 against the manifest.
2. Starts a local Supabase stack on the runner (same Postgres major as the backup), restores the
   app dump (`pg_restore --no-owner`), then the auth/storage data (replica mode, so no trigger
   fires; `cron.job` rows are counted from the dump and never loaded, so no job runs), recreates
   triggers on auth/storage tables from the manifest, and compares exact row counts per table and
   the catalog counts (tables, functions, triggers, policies, indexes, views, cron jobs).
3. Runs the JSON snapshot through `node scripts/restore.mjs <file> --rehearse` against the same
   local stack, so the old format stays proven.
4. Writes each Firestore backup into the local emulator, reads it back with the backup's own walker
   and compares document counts per collection and every field value.
5. Job summary with counts only; beat `church-backup-rehearsal` (35-day window).

Pass = every step green, 0 real restore errors, every count equal. Dispatching with
`self_test_mismatch` makes one expected count wrong on purpose; that run must end red.

Proven before merge (2026-10-06, synthetic data only): `npm run test:pg` runs the real JSON pass,
catalog queries, `pg_dump`, the cloud job (Drive and Firestore faked), the Drive fetch and this
rehearsal against a throwaway local Postgres 16 cluster: 9 tables, 11 rows, 2 functions, 1 trigger,
1 policy, 2 cron jobs (counted, none loaded), 1 auth-table trigger, 0 real restore errors (1 benign:
`schema "public" already exists`); the deliberate mismatch turned it red. The Supabase stack and
the Firestore emulator themselves run only in GitHub Actions; record the first real run here.

The Firestore restore path of `restore.mjs` was broken from 2026-08-10 until 2026-10-06 (it sent
`Bearer [object Promise]`); fixed and covered by `test/restore-firestore-token.test.mjs`. With
`FIRESTORE_EMULATOR_HOST` set it writes to the local emulator only.

## October 2, 2026 — PASSED — Mac data backup, first real run and rehearsals

The first real run of `com.anthony.mac-data-backup` (started by hand under launchd at 11:55 AM,
plain files, no encryption by Anthony's decision) finished green: **23 of 23 sets ok**. Drive then
held 22 snapshot files and 534 media files (1.61 GB) in `Automation/Backups/mac-data`, and 20
snapshot files (0.69 GB) in `Work/OptimuMedicine/Backups/mac-work-data`, each with a ledger row
from a genuine read. `npm run mac:verify -- --offsite 3`: **48 verified, 0 failed** (every set's
newest snapshot, locally and on Drive, plus sampled media files).

One rehearsal per kind into `~/Backups/mac-data/rehearsal/` (counts only; work sets show no
names), then `--clean-rehearsal`:

| Kind | Set | Result |
|---|---|---|
| tar, personal | app-state | 242 of 242 files restored |
| tar, work | om-rcm-runs | 213 of 213 files restored |
| sqlite, personal | personal-flow-db | integrity ok, 9 tables, 26 of 26 rows |
| sqlite, work | codex-app-db | integrity ok, 13 tables, 770 of 770 rows |
| git (anchor), personal | code-not-on-github | 5 repos rebuilt in empty repositories, 1,298 commits, 1 untracked file |
| git (anchor), work | om-git | 6 repos, 1,193 commits, 4 of 4 uncommitted patches apply, 126 untracked files, 5 detached work branches |
| media copy | media-libraries | 209 pictures copied back from Drive, each matching its recorded SHA-256 |

Not yet proven (waits for real nights, Section 10 of the plan): every file confirmed uploaded by
Google, a restore from a Drive-only copy after eviction, and an incremental git snapshot on top
of its anchor on real data.

## August 10, 2026 — PASSED — encrypted backup and restore-readability verification

A real encrypted backup completed at **2:20 PM** with exit 0 and reached **7/7 sources**:

| Source | Result |
|---|---|
| `lv-zion-duties` | 7 collections, 644 documents |
| `lv-wm-prayer` | 5 collections, 365 documents |
| `lvz-rooms` | 5 collections, 194 documents |
| `lvz-tours-2026` | 4 collections, 10 documents |
| Shared Supabase | 54 tables, 3,771 rows |
| Preaching Partner | 489 tables, 9,015 rows |
| Personal Plaud | 23 tables, 4,742 rows |

Every new local and offsite encrypted file decrypted and contained data. The overall verifier
reported **75/75 readable**, and all seven local/offsite encrypted pairs were byte-identical.
This verifies encryption, offsite copying, decryption, and readability. It did **not** run a
destructive restore against a live database; the isolated restore rehearsals below remain the
evidence for the non-destructive restore paths.

## August 1, 2026 — PASSED — LV Zion / Preaching Supabase

The first real encrypted backup of the shared LV Zion production database was
created after its session-pooler connection was saved in the Mac Keychain. No
connection string, backup content, or encryption material was committed.

| Step | Result |
|---|---|
| Take a real encrypted backup | 471 tables and 5,819 rows, with 82 intentionally skipped by policy; copied to Google Drive |
| Restore rehearsal | 206 non-empty tables restored into `rehearsal_20260801_restore`; every reported row count matched |
| Empty Study Rooms tables | The targeted repeat recreated and matched all six Rooms tables: five empty tables at 0/0 and `rooms_resource_units` at 12/12 |
| Clean up | The verified temporary schema was dropped after the comparison |
| Study Rooms Firebase rollback proof | Fresh 129-document backup restored 129/129 into isolated collections, then all five temporary collections were removed |

### One real bug this rehearsal caught

The original Postgres rehearsal joined a source schema and table name directly.
Postgres truncates identifiers at 63 bytes, so two long historical backup table
names collided. The scratch-name helper now retains a readable prefix and adds a
stable digest of the complete source identity; its regression test proves the
previously colliding names remain distinct. The real rehearsal was repeated
after the correction and passed.

The same repeat exposed a second blind spot: an empty table had no first row
from which the rehearsal could infer its columns, so it was being skipped.
Restore now uses the backup's captured column metadata for empty tables. The
six newly created Study Rooms tables were restore-tested with that path and
the temporary schema was removed after the comparison.

## August 1, 2026 — PASSED — Personal Plaud added

Personal Plaud stores every transcript, to-do, memory and template answer in one SQLite file —
Plaud's own cloud only ever holds the raw AUDIO, so this file was the one and only copy of
everything the app has built from it. Rehearsed by Claude on Anthony's Mac.

A SQLite database backs up differently from the Firestore/Supabase sources above: the file itself
IS the backup (via `.backup`, which takes a consistent snapshot even while the app is writing
under WAL — a plain file copy could catch a torn state), not rows re-encoded as JSON.

| Step | Result |
|---|---|
| Dry run reaches and reads the live database | 23 tables, 2,138 rows, no write |
| Take a real encrypted backup | 15,792 KB file written, `0600`, copied to Google Drive |
| Decrypt and integrity-check it | Decrypts; `PRAGMA integrity_check` = `ok`; 2,138 rows counted |
| Rehearse a restore | Wrote a full, standalone, integrity-checked copy — **never touched the live file** |
| Compare rehearsed copy against live data | `recordings` table **byte-identical** (`diff` of a full `.dump`); `recordings`/`todos` row counts matched exactly (58 / 17) |
| Clean up the rehearsal copy, including WAL sidecars | Confirmed gone — directory listing empty afterwards |
| Restore with no mode flag | Refused, exit code 2 |
| `--overwrite-live` with no confirmation | Refused, exit code 2 |
| `--overwrite-live` file-lock guard | The live service (`uvicorn`/Python) was confirmed holding the file open via `lsof` at the time — the guard that checks exactly this was verified to detect it correctly. The live-overwrite path itself was deliberately **not** run against production; a rehearsed restore already proves the file restores correctly, and there is no reason to touch the live database for this rehearsal. |

### One real bug this rehearsal caught

The first version of `--clean-rehearsal` only deleted the `.db` file it wrote, not the `-wal`/`-shm`
sidecar files SQLite creates the moment anything opens it to look inside — which happened during
this very rehearsal, to compare the restored data against live. Fixed to match all three by the
shared `_<source>.db` suffix; re-rehearsed and re-cleaned to confirm the fix.

### Not yet rehearsed

`--overwrite-live` was never run against the real Personal Plaud database (see above — the file-lock
guard was verified directly instead, without touching production). If it is ever genuinely needed,
rehearse it first against a disposable copy of the live file, not the original.

## July 28, 2026 — PASSED

Rehearsed by Claude on Anthony's Mac. No live data was written to or deleted at any point; every
restore went into scratch collections prefixed `rehearsal_20260728_`, which were removed
afterwards and verified gone.

### What was tested

| Step | Result |
|---|---|
| Take a real encrypted backup of all four Firebase databases | 4 files written, `0600`, directory `0700` |
| Copy to Google Drive | 4 files present in `My Drive/Backups/church-data/` |
| Decrypt each backup and count contents | All 4 decrypt; counts match the live databases exactly |
| Restore the smallest database (Exhibition Tours, 10 documents) | **10 / 10 restored** |
| Compare restored documents against live, field by field | **All 7 tour documents byte-identical**; document IDs preserved |
| Restore the largest database (Worship duties, 589 documents) | **589 / 589 restored** in 72 seconds |
| Remove all rehearsal data | 599 documents deleted; independent sweep found **0 leftovers** |
| Confirm live data untouched | Counts before and after identical: 589 / 358 / 99 / 10 |

### Counts verified

| Database | Collections | Documents |
|---|---|---|
| `lv-zion-duties` — Worship duties + New Song | 7 | 589 |
| `lv-wm-prayer` — Morning Prayer | 5 | 358 |
| `lvz-rooms` — Study Rooms | 5 | 99 |
| `lvz-tours-2026` — Exhibition Tours | 4 | 10 |

These were measured three independent ways — a direct count against the live databases before any
backup existed, the backup script's own tally, and by decrypting the finished files — and all
three agree.

### The safety guards were tested too, not assumed

| Attempt | Outcome |
|---|---|
| Restore with no mode flag | Refused, exit code 2 |
| `--overwrite-live` with no confirmation | Refused, exit code 2 |
| `--overwrite-live` with a wrong confirmation phrase | Refused, exit code 2 |
| Backup with a wrong database password | Reported as a failure, exit code 1 |
| Backup with the IPv6-only connection string | Rejected before connecting, with the reason |

### One real bug this rehearsal caught

The first cleanup pass removed 540 of 589 rehearsal documents and reported success. The listing
step read only the first page of results, so 49 documents were silently left behind in a live
project. Fixed by paginating and re-listing until the collection is genuinely empty, then
re-verified: 49 removed, independent sweep confirmed zero remaining.

This is the argument for rehearsing rather than trusting. The bug was in the cleanup path, which
only ever runs during a rehearsal — but the same page-one-only mistake in the *backup* path would
have produced backups quietly missing everything past the first few hundred documents.

### Current status

All seven sources now have a live encrypted local/offsite pair with readable contents. The
August 10 verification intentionally stopped at decryption/readability; no live database was
overwritten or destructively restored.
