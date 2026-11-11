# Church Data Backup — User Manual

Two backups run by themselves every night. You do not have to do anything.

| When | What | Where the copies go |
|---|---|---|
| 3:30 AM | Your church apps' databases and Personal Plaud | This Mac (`~/Backups/church-data/`) and Google Drive (`My Drive/Automation/Backups/church-data`) |
| 4:30 AM | The data on this Mac that exists nowhere else | Google Drive: personal and church items in `My Drive/Automation/Backups/mac-data`, anything to do with OptimuMedicine in `My Drive/Work/OptimuMedicine/Backups/mac-work-data` |

Since October 2, 2026 the copies are **plain files**, not locked: you asked for no passphrase.
They are readable by anyone who can open your Google Drive, so your Drive sign-in is what
protects them. (The church copies from before October 2 are still locked; the key for those
stays in this Mac's Keychain, and `npm run verify` opens them for you.)

## 3:30 AM: the church apps

| Database | What would be lost without it |
|---|---|
| Worship duties + New Song | Every assignment, setlist and song history |
| Morning Prayer Gathering | The schedule, members and sign-ups |
| Study Rooms | Bookings and the private notes only admins can see |
| Exhibition Tours | Tours, exhibitions and bookings |
| LV Zion database (LV Zion app, LV Mission, Mother's Love, Bible Study Tracker, Academy Quiz) | Partner assignments, locations, sign-ups, contacts, all quiz work, and everyone's logins. Since November 11, 2026 also every Mother's Love recognition, its hearts and the campaign's admin records |
| LV Zion App, new (its own database, since October 7, 2026) | Everything the new church app stores: people, accounts, and later worship duties and room bookings |
| Personal Plaud | Transcripts, to-dos and memories |

The Mac keeps 14 nightly and 8 weekly copies of each. Google Drive keeps every copy.

## 4:30 AM: this Mac's own data

What it covers, in plain words:

- **App settings and job state** your automations depend on (church announcements, Docs Scout,
  the song tools, the alerts and heartbeats).
- **Small local databases**: the Preaching Companion pilot contacts, Personal Flow, the Codex
  app, AI usage history, the Browser Shield archive.
- **Exhibition panel files**, AI-made pictures and videos, and the concert packages. Pictures
  and videos are copied as **ordinary files** you can open straight from Drive.
- **Code that never reached GitHub** (unpushed commits and unsaved edits in your projects).
- **Claude and Codex memories and plans.**
- **The OptimuMedicine work folders**, including the old project's archive (copied without
  anyone opening it). These go only to the Work folder in Drive.

What it leaves out on purpose:

- Passwords, keys, tokens and sign-in files, wherever they are.
- Things that can be rebuilt (downloaded tools, caches, build output).
- Things already backed up elsewhere: Desktop, Documents and Photos (iCloud), both OneDrives,
  code already on GitHub, the church databases (3:30 AM job), Money Desk (its own backup).
- Signal's message history and the Apple Music library: you chose to leave these out for now.

How much is kept: nightly items keep 14 daily copies plus one a week for 8 weeks; weekly items
keep 8; one-time archives keep their first copy forever. Something that has not changed is not
copied again. A file you delete from the Mac is **never** deleted from Drive because of that.

## Checking it yourself

```bash
cd ~/Projects/church-data-backup
npm run mac:status    # last night's Mac backup, in one screen
npm run mac:verify    # opens the newest copy of everything and checks it
npm run verify        # the same for the church backup
```

Watchman checks both every morning and only messages you if something is wrong.

## If you ever need something back

**Ask Claude.** Restores only ever go into a private practice folder
(`~/Backups/mac-data/rehearsal/`) so nothing on your Mac is overwritten by accident; copying a
file back to its real place is a separate step you approve. For pictures and videos you can also
just open Google Drive and download the file.

Church databases: the restore tool refuses to overwrite live data without a deliberate
confirmation phrase, on purpose.

## If something goes wrong

If Google Drive is signed out or unmounted, the snapshot copies still complete on the Mac (pictures
and videos wait, because they copy straight to Drive), the Drive step is retried, the night is
marked failed so Watchman tells you, and nothing local is deleted until Drive has caught up. If a Drive step ever hangs, it is stopped at its deadline (before 7:30 AM)
and reported, instead of blocking the next night.

```bash
tail -40 ~/Library/Logs/church-data-backup/backup.log
tail -40 ~/Library/Logs/mac-data-backup/backup.log
```

Run either one by hand:

```bash
launchctl kickstart -k gui/$(id -u)/com.anthony.church-data-backup
launchctl kickstart -k gui/$(id -u)/com.anthony.mac-data-backup
```

**Backup now for an Entry repair or a migration (from cutover day).** The church databases are
then backed up in the cloud, not on this Mac. On your phone or computer: GitHub, the
church-data-backup repository, Actions, "Cloud church backup", Run workflow, choose receipt
**on**, Run. About 4 minutes later the LV Zion admin panel shows a fresh receipt; start the repair
within 30 minutes. The Mac then only backs up Personal Plaud, exactly as before.
