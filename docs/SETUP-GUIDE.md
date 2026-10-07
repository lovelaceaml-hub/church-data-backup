# Setup Guide — Church Data Backup

**Everything is set up.** Both nightly jobs are installed: the church backup at 3:30 AM and the
Mac data backup at 4:30 AM. There is nothing you need to do.

Since October 2, 2026 there is no passphrase to look after: you chose plain, unlocked copies for
both jobs. The only key that still matters is the old one in this Mac's Keychain
(`church-backup-passphrase`), and only for the locked church copies made before October 2;
`npm run verify` and the restore tool use it automatically when they open one of those.

---

## If the church dry run ever says “awaiting setup”

There are seven sources: the four Firestore projects, the LV Zion Supabase database
(`lv-preaching`, Keychain entry `church-backup-db-url-preaching`, which also holds the Bible Study
Tracker and Academy Quiz), the new LV Zion App database (`lv-zion-app`, Keychain entry
`church-backup-db-url-lv-zion-app`, added October 7, 2026), and Personal Plaud. No database password is ever pasted into this repo
or a command line.

**The LV Zion database** (`lv-preaching`)

1. Go to **supabase.com** and open the project.
2. Click the **Connect** button at the top (or *Project Settings → Database*).
3. Choose the **Session pooler** connection string and copy it. **It must say `pooler`.**
4. Replace `[YOUR-PASSWORD]` with your database password.
5. In Terminal, run this. It asks for the connection string and hides what you type:

```bash
security add-generic-password -U -a "$USER" -s church-backup-db-url-preaching -w
```

Then check:

```bash
cd ~/Projects/church-data-backup && npm run backup:dry
```

All seven lines should say `ok`.

**The new LV Zion App database** (`lv-zion-app`)

Same steps as above, with the project `lv-zion-app` and this Keychain entry (it was filled in on
October 7, 2026 when the project was created; redo it only if the database password changes):

```bash
security add-generic-password -U -a "$USER" -s church-backup-db-url-lv-zion-app -w
```

## If the Mac data job ever needs reinstalling

```bash
bash ~/Projects/church-data-backup/scripts/install-mac.sh
```

It replaces and reloads only the 4:30 AM job; the church job is untouched. To check what the Mac
job would back up without writing anything:

```bash
cd ~/Projects/church-data-backup && npm run mac:dry
```

## If macOS ever blocks the Mac job from Pictures, Movies or Music

Open **System Settings → Privacy & Security → Files and Folders** (or **Full Disk Access**) and
allow `node` for those folders. Agents cannot change security settings for you.
