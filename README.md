# Church Data Backup

Two nightly backups: your church apps' databases (3:30 AM), and the data on this Mac that exists
nowhere else (4:30 AM). Copies go to Google Drive as plain files you can open; each copy is read
back from Drive and checked before anything older is removed.

## Quick links

| | |
|---|---|
| **What it does, in plain language** | [docs/USER-MANUAL.md](docs/USER-MANUAL.md) |
| **Current status and how to run it** | [docs/HANDOFF.md](docs/HANDOFF.md) |
| **Setup (all done) and how to reinstall** | [docs/SETUP-GUIDE.md](docs/SETUP-GUIDE.md) |
| **Proof the backups can be restored** | [docs/RESTORE-REHEARSAL.md](docs/RESTORE-REHEARSAL.md) |
| **How it was built and why** | [docs/CREATION-GUIDE.md](docs/CREATION-GUIDE.md) |
| **Mac data backup plan and build log** | [docs/PLAN-mac-data-backup.md](docs/PLAN-mac-data-backup.md) |
| Church copies (Drive) | [My Drive/Automation/Backups/church-data](</Users/anthony/Library/CloudStorage/GoogleDrive-lovelace.aml@gmail.com/My Drive/Automation/Backups/church-data>) |
| Mac copies, personal and church (Drive) | [My Drive/Automation/Backups/mac-data](</Users/anthony/Library/CloudStorage/GoogleDrive-lovelace.aml@gmail.com/My Drive/Automation/Backups/mac-data>) |
| Mac copies, OptimuMedicine work (Drive) | [My Drive/Work/OptimuMedicine/Backups/mac-work-data](</Users/anthony/Library/CloudStorage/GoogleDrive-lovelace.aml@gmail.com/My Drive/Work/OptimuMedicine/Backups/mac-work-data>) |
| On this Mac | `/Users/anthony/Backups/church-data/` and `/Users/anthony/Backups/mac-data/` |
| Runs by itself | 3:30 AM (church) and 4:30 AM (Mac), nothing to open |

## Cloud church backup (not switched on yet, see docs/CLOUD-SWITCH.md)

From cutover day the church databases (four Firestore apps and the LV Zion Supabase database) are
backed up every night by GitHub Actions, with no Mac involved: `.github/workflows/cloud-backup.yml`
writes plain files into the Drive folder `church-data (cloud)` and checks each one against Google's
own checksums. A monthly restore rehearsal (`.github/workflows/restore-rehearsal.yml`) proves the
copies restore. The Mac church job then backs up only Personal Plaud, to the same place as today.

**Backup now** (before an Entry repair or a production migration): GitHub, Actions, "Cloud church
backup", Run workflow, receipt **on**. Or `gh workflow run cloud-backup.yml -R
lovelaceaml-hub/church-data-backup -f receipt=on`. Details: [docs/HANDOFF.md](docs/HANDOFF.md).

## Status

**Church backup: live since July 2026**, seven sources, verified nightly. Plain copies since
October 2, 2026 (the older copies stay locked and still open with `npm run verify`). Since
November 11, 2026 the LV Zion database copy includes every Mother's Love recognition and heart.

**Mac data backup: live since October 2, 2026.** The first real run (11:55 AM, under launchd)
finished green with 23 of 23 sets; `npm run mac:verify -- --offsite 3` opened 48 copies (local and Drive) with 0 failures, and one
restore rehearsal of every kind matched exactly ([details](docs/RESTORE-REHEARSAL.md)). It runs
nightly at 4:30 AM; Watchman alerts after 30 hours of silence or any red night.

| Church database | Backed up |
|---|---|
| Worship duties + New Song | Firestore, nightly |
| Morning Prayer | Firestore, nightly |
| Study Rooms | Firestore, nightly |
| Exhibition Tours | Firestore, nightly |
| LV Zion database (LV Zion app, LV Mission, Mother's Love, Bible Study Tracker, Academy Quiz) | Supabase, nightly |
| LV Zion App, new (its own database, added October 7, 2026) | Supabase, nightly |
| Personal Plaud (transcripts, to-dos, memories) | SQLite, nightly |

## Everyday commands

```bash
cd ~/Projects/church-data-backup

npm run mac:status    # last night's Mac backup in one screen
npm run mac:verify    # open and check the newest Mac copies
npm run verify        # open and check the newest church copies
npm run backup:dry    # church: check every database is reachable, write nothing
npm run mac:dry       # Mac: list what each set would take, write nothing
```
