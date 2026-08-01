# Setup Guide — Church Data Backup

**Most of this is already done.** The backup is installed, running nightly at 3:30 AM, and has
already protected your four Firebase church apps, Personal Plaud, and the LV
Zion/Preaching database. One setup step remains: the shared Supabase database.

---

## Step 1 — Save the passphrase somewhere off this Mac *(most important)*

Your backups are encrypted. The key is in this Mac's Keychain. **If the Mac is lost or dies, the
copies in Google Drive are unreadable without that key** — which would make the whole exercise
pointless at exactly the moment you need it.

1. Open Terminal and run:
   ```bash
   security find-generic-password -s church-backup-passphrase -w
   ```
2. Copy what it prints into your **password manager**, named something like
   *"Church backup passphrase"*.

That's it. Do not put it in a note in this folder, in a document, or anywhere on this Mac — the
whole point is that it survives the Mac.

---

## Step 2 — Connect the remaining shared Supabase database

Six of your seven databases are backed up already. The LV Zion/Preaching
connection was configured and restore-tested on August 1, 2026. The shared
Supabase database still needs a password only you can fetch. Until this is done
the backup reports *"1 awaiting setup"* and carries on — it is not broken, just
incomplete.

> Why not use the password already on this Mac? There is one, but it belongs to a limited
> `family_budget_app` account that cannot see the Academy Quiz or the login tables. Backing up
> through it would produce a backup that looks fine and is quietly missing most of your data.

### For each of the two projects

**Project A — the shared database** (Bible Study Tracker + Academy Quiz + Family Budget)

1. Go to **supabase.com** and open the project.
2. Click the **Connect** button at the top (or *Project Settings → Database*).
3. Choose the **Session pooler** connection string and copy it.
   - It looks like `postgresql://postgres.xxxx:[YOUR-PASSWORD]@aws-0-...pooler.supabase.com:5432/postgres`
   - **It must say `pooler`.** The other one only works on some networks and would fail at night.
4. Replace `[YOUR-PASSWORD]` with your database password.
5. In Terminal, run the line below for that project. **It will ask for the connection string and
   hide what you type** — nothing is echoed to the screen, saved to a file, or put in your
   command history.

Project A (shared):
```bash
security add-generic-password -U -a "$USER" -s church-backup-db-url-shared -w
```

Paste the connection string at the prompt and press Return. It asks twice to confirm.

### Then check it worked

```bash
cd ~/Projects/church-data-backup && npm run backup:dry
```

All seven lines should say `ok`. Until the shared database is connected, its
line will say `awaiting setup`. If one says the string is "the direct db.*
host", you copied the wrong one — go back and pick **Session pooler**.

---

## How you know it is working

You don't have to check. The Watchman looks at this every morning and messages you **only if it
stops**. Silence means the backups are running.

If you want to look anyway:

```bash
cd ~/Projects/church-data-backup && npm run verify
```

That decrypts the most recent backup of each database and prints how many records are inside.
