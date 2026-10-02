# Church Data Backup

Nightly encrypted backups of everything your church apps store — kept on this Mac and in your
Google Drive, with decryption and restore-readability actually tested.

## Quick links

| | |
|---|---|
| **What it does, in plain language** | [docs/USER-MANUAL.md](docs/USER-MANUAL.md) |
| **One safety step still needing you** | [docs/SETUP-GUIDE.md](docs/SETUP-GUIDE.md) |
| **Proof the backup files are readable** | [docs/RESTORE-REHEARSAL.md](docs/RESTORE-REHEARSAL.md) |
| **How it was built and why** | [docs/CREATION-GUIDE.md](docs/CREATION-GUIDE.md) |
| **Active plan: Mac data backup** | [docs/PLAN-mac-data-backup.md](docs/PLAN-mac-data-backup.md), planned 2026-10-02, not started |
| **Current handoff** | [docs/HANDOFF.md](docs/HANDOFF.md) |
| Runs by itself | Every night at 3:30 AM — nothing to open |
| Backups live in | `/Users/anthony/Backups/church-data/` · [Google Drive copy](</Users/anthony/Library/CloudStorage/GoogleDrive-lovelace.aml@gmail.com/My Drive/Backups/church-data>) |

## Status

**Live and verified.** A real encrypted backup completed at **2:20 PM on August
10, 2026** with exit 0 and **7/7 sources**. Every new local and offsite file
decrypted and contained data; the overall verifier reported **75/75 readable**,
and all seven local/offsite encrypted pairs were byte-identical. This proves
backup, copy, and restore-readability; it did not run a destructive restore
against a live database.

If Google Drive is temporarily unmounted, the nightly job retries three times,
reports a failure to Watchman, keeps every local encrypted copy, and pauses
local rotation. The next successful run catches up and SHA-256-verifies every
retained encrypted file before rotation resumes.

| Database | Backed up | Restore rehearsed |
|---|---|---|
| Worship duties + New Song | Encrypted backup — 7 collections, 644 documents | Readability verified; prior isolated rehearsal: 589/589, byte-identical |
| Morning Prayer | Encrypted backup — 5 collections, 365 documents | Readability verified; same code path |
| Study Rooms | Encrypted backup — 5 collections, 194 documents | Readability verified; prior isolated rehearsal: 129/129, cleaned up |
| Exhibition Tours | Encrypted backup — 4 collections, 10 documents | Readability verified; prior isolated rehearsal: 10/10, byte-identical |
| Personal Plaud (transcripts, to-dos, memories) | Encrypted backup — 23 tables, 4,742 rows | Readability verified; prior isolated rehearsal: byte-identical, integrity-checked |
| LV Zion database (LV Zion app, LV Mission, Mother's Love, Bible Study Tracker, Academy Quiz) | Encrypted backup — 489 tables, 9,015 rows (82 policy-skipped) | Readability verified; prior isolated restore rehearsal retained |

On September 30, 2026 the old shared Supabase database (Bible Study Tracker, Academy Quiz and Family Budget) was deleted. The Tracker and Quiz moved into the LV Zion database above, and Family Budget was retired, so nightly runs now back up six sources. The table figures are from the August verification.

## Everyday commands

```bash
cd ~/Projects/church-data-backup

npm run verify        # decrypt the newest backups and show what is inside
npm run backup:dry    # check every database is reachable, write nothing
npm run backup        # take a backup now
```

## One thing you must not skip

The backups are encrypted, and the key lives in this Mac's Keychain. **Copy it into your password
manager** — otherwise the copies in Google Drive become unreadable at exactly the moment you need
them. [Setup Guide step 1](docs/SETUP-GUIDE.md).
