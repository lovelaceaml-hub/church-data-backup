# Church Data Backup

Nightly encrypted backups of everything your church apps store — kept on this Mac and in your
Google Drive, with a restore that has actually been tested.

## Quick links

| | |
|---|---|
| **What it does, in plain language** | [docs/USER-MANUAL.md](docs/USER-MANUAL.md) |
| **The two steps still needing you** | [docs/SETUP-GUIDE.md](docs/SETUP-GUIDE.md) |
| **Proof the backups actually restore** | [docs/RESTORE-REHEARSAL.md](docs/RESTORE-REHEARSAL.md) |
| **How it was built and why** | [docs/CREATION-GUIDE.md](docs/CREATION-GUIDE.md) |
| Runs by itself | Every night at 3:30 AM — nothing to open |
| Backups live in | `~/Backups/church-data/` · `Google Drive/My Drive/Backups/church-data/` |

## Status

**Live.** Six of seven databases back up nightly. The LV Zion/Preaching
Supabase database completed its first real encrypted backup and restore
rehearsal on August 1, 2026. Only the shared Supabase database still awaits a
connection string — [Setup Guide step 2](docs/SETUP-GUIDE.md).

| Database | Backed up | Restore rehearsed |
|---|---|---|
| Worship duties + New Song | Yes — 589 documents | Yes — 589/589, byte-identical |
| Morning Prayer | Yes — 358 documents | Covered by the same code path |
| Study Rooms | Yes — 129 documents | Yes — 129/129, isolated restore cleaned up |
| Exhibition Tours | Yes — 10 documents | Yes — 10/10, byte-identical |
| Personal Plaud (transcripts, to-dos, memories) | Yes — 2,138 rows, 23 tables | Yes — byte-identical, integrity-checked |
| Bible Study Tracker · Academy Quiz · Family Budget | **Awaiting connection string** | Not yet |
| Preaching Partner | Yes — 471 tables, 5,819 rows | Yes — 206 non-empty tables plus all 6 Study Rooms tables matched; scratch schema removed |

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
