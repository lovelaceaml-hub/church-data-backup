# Church Data Backup — User Manual

Every night at 3:30 AM this makes an encrypted copy of everything your church apps store, keeps
it on this Mac, and puts a second copy in your Google Drive. You do not have to do anything.

## What it protects

| Database | What would be lost without it |
|---|---|
| Worship duties + New Song | Every assignment, setlist and song history |
| Morning Prayer Gathering | The schedule, members and sign-ups |
| Study Rooms | Bookings and the private notes only admins can see |
| Exhibition Tours | Tours, exhibitions and bookings |
| Bible Study Tracker · Academy Quiz · Family Budget | Contacts, all quiz work, household finances — *and everyone's logins* |
| Preaching Partner | Partner assignments, locations and sign-ups |

The last two are Supabase databases on the free plan, which takes **no backups at all**. If a
table were dropped there, the data would simply be gone.

## Where the copies are

- **On this Mac:** `~/Backups/church-data/` — locked so only your account can read it.
- **In Google Drive:** `My Drive/Backups/church-data/` — so losing the Mac does not lose the backups.

Both hold **14 nightly copies** and **8 weekly copies** of each database, then the oldest roll off.

Everything is encrypted with AES-256 before it leaves memory. Google can only see an unreadable
blob. Nobody without your passphrase can read any of it — **including you**, which is why the
passphrase must live in your password manager and not only on this Mac.

## Checking a backup yourself

```bash
cd ~/Projects/church-data-backup && npm run verify
```

It decrypts the newest backup of each database and prints what is inside — collection by
collection, table by table. If it prints counts, your backups are real.

## If you ever need to actually restore

**Stop and ask Claude.** Restoring is the one operation here that can destroy live data, and it
should be done deliberately with someone watching. The tool refuses to overwrite anything without
an explicit confirmation phrase, on purpose.

There are two modes:

- **Rehearsal** — writes the backup into scratch collections alongside the real ones, so you can
  confirm it works without touching anything live. This is what was done to prove the backup is
  genuine, and it can be repeated any time.
- **Real restore** — replaces live data. Requires a deliberate confirmation phrase that you would
  have to be told; it cannot happen by accident or by running the wrong command.

## Has it been tested?

Yes — see [RESTORE-REHEARSAL.md](RESTORE-REHEARSAL.md). An untested backup is a guess. This one
was restored and checked document-by-document against the live data on July 28, 2026.

## If something goes wrong

The Watchman checks this every morning and messages you only if it stops working, so you should
not need to remember anything. To look yourself:

If Google Drive is signed out or unmounted at 3:30 AM, the local encrypted backup still completes.
The job retries the Drive copy three times, then marks the run failed so Watchman can alert you. It
does not throw away older local backups while Drive is unavailable; the next healthy night catches
up every retained encrypted file automatically.

```bash
tail -20 ~/Library/Logs/church-data-backup/backup.log
```

Run it by hand at any time:

```bash
launchctl kickstart -k gui/$(id -u)/com.anthony.church-data-backup
```
