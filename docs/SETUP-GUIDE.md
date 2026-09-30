# Setup Guide — Church Data Backup

**Most of this is already done.** The backup is installed, running nightly at 3:30 AM, and a real
encrypted run completed at **2:20 PM on August 10, 2026** with exit 0. It reached **7/7 sources**;
all new local/offsite files decrypted with data, the verifier reported **75/75 readable**, and the
seven local/offsite encrypted pairs were byte-identical. One safety step remains: copy the
encryption passphrase into your password manager. This was a restore-readability check, not a
destructive restore against a live database.

---

## Step 1 — Save the passphrase somewhere off this Mac *(most important)*

Your backups are encrypted. The key is in this Mac's Keychain. **If the Mac is lost or dies, the
copies in Google Drive are unreadable without that key** — which would make the whole exercise
pointless at exactly the moment you need it.

1. Open Terminal and run:
   ```bash
   security find-generic-password -a "$USER" -s church-backup-passphrase -w
   ```
2. Copy what it prints into your **password manager**, named something like
   *"Church backup passphrase"*.

That's it. Do not put it in a note in this folder, in a document, or anywhere on this Mac — the
whole point is that it survives the Mac.

---

## Step 2 — Review the source check

Since September 30, 2026 there are six sources: the four Firestore projects, the LV Zion Supabase
database (`lv-preaching`, Keychain entry `church-backup-db-url-preaching`, which now also holds the
Bible Study Tracker and Academy Quiz), and Personal Plaud. The old shared database and its Keychain
entry `church-backup-db-url-shared` are no longer used; that project was deleted. No database password needs to be pasted into this
repo or a command line. The run and verifier are complete; the fallback instructions below are
only for a future reconfiguration.

### If the dry-run ever says “awaiting setup” again

**The LV Zion database** (`lv-preaching`)

1. Go to **supabase.com** and open the project.
2. Click the **Connect** button at the top (or *Project Settings → Database*).
3. Choose the **Session pooler** connection string and copy it.
   - It looks like `postgresql://postgres.xxxx:[YOUR-PASSWORD]@aws-0-...pooler.supabase.com:5432/postgres`
   - **It must say `pooler`.** The other one only works on some networks and would fail at night.
4. Replace `[YOUR-PASSWORD]` with your database password.
5. In Terminal, run the line below for that project. **It will ask for the connection string and
   hide what you type** — nothing is echoed to the screen, saved to a file, or put in your
   command history.

LV Zion database:
```bash
security add-generic-password -U -a "$USER" -s church-backup-db-url-preaching -w
```

Paste the connection string at the prompt and press Return. It asks twice to confirm.

### Then check it worked

```bash
cd ~/Projects/church-data-backup && npm run backup:dry
```

All six lines should say `ok`. If one says `awaiting setup` after a future
Keychain change, repeat the database steps above. If one says the string
is "the direct db.* host", you copied the wrong one — go back and pick
**Session pooler**.

---

## How you know it is working

You don't have to check. The Watchman looks at this every morning and messages you **only if it
stops**. Silence means the backups are running.

The Drive leg is fail-loud: it retries three times, exits non-zero, and writes a failed heartbeat
when the configured Drive root is unavailable. Local encrypted backups remain in
`/Users/anthony/Backups/church-data/`, and rotation pauses until the mounted
[Drive folder](</Users/anthony/Library/CloudStorage/GoogleDrive-lovelace.aml@gmail.com/My Drive/Backups/church-data>)
has caught up and every copied file is SHA-256 verified.

If you want to look anyway:

```bash
cd ~/Projects/church-data-backup && npm run verify
```

That decrypts the most recent backup of each database and prints how many records are inside. The
completed August 10 verification reported **75/75 readable** files and matching local/offsite
pairs.
