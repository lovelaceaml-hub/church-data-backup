# Switching the church backup to the cloud

Status on 2026-11-03: built, never switched on. No run has passed since 2026-10-06. The repository
has no Actions secrets or variables, so the job stops at its first Google step. From 2026-10-17 to
2026-10-31 the jobs did not start at all, because GitHub billing had stopped them. The Mac job still
does all the backing up.
The cloud workflows are manual only until the steps below are done.

Status on 2026-11-11: steps 1, 2 and most of 4 are done (the two Google identity variables and the four Supabase and receipt secrets are set). The dry run of 2026-11-04 then failed on the main database's custom roles; that is fixed in code (the roles are recorded, not refused), and the dry run of 2026-11-12 passed, 6 of 6 sources. **Next is step 3, the Google Drive sign-in, which needs Anthony at the Mac**, then step 5.

The job holds church data only: Firestore and Supabase app data. No patient data. Personal Plaud
stays on the Mac.

## What it needs

Repository secrets (values never go in a file, chat or log):

| Name | Where the value comes from |
|---|---|
| `GDRIVE_CLIENT_ID`, `GDRIVE_CLIENT_SECRET`, `GDRIVE_REFRESH_TOKEN` | `scripts/oauth-consent.mjs` writes all three (Google sign-in on the Mac) |
| `SUPABASE_DB_URL_PREACHING` | Keychain entry `church-backup-db-url-preaching`, session pooler string |
| `SUPABASE_DB_URL_LVZION` | Keychain entry `church-backup-db-url-lv-zion-app`. Optional: skipped until set |
| `LV_ZION_BACKUP_RECEIPT_ENDPOINT`, `LV_ZION_BACKUP_RECEIPT_SECRET` | Keychain entries read by `scripts/receipt.mjs` |
| `OPS_BEAT_URL`, `OPS_TOKEN_CLOUD`, `NTFY_TOPIC` | Optional monitoring. Without them, GitHub's failure email is the alert |

Repository variables: `GCP_WIF_PROVIDER`, `GCP_BACKUP_SA` (printed by the Cloud Shell script below),
`GDRIVE_FOLDER_ID` (printed by the bootstrap run), `GDRIVE_OWNER_EMAIL` (optional),
`CLOUD_BACKUP_RECEIPT` (`off` until step 6).

## Steps

Each step needs Anthony's yes. Nothing here turns off the Mac job until step 7.

1. Merge this change.
2. Run `ops/cloud-shell/backup-reader-wif.sh` in Google Cloud Shell, signed in as the owner of the
   church Firebase projects. It creates a read-only, keyless identity. Save the two values it prints
   as `GCP_WIF_PROVIDER` and `GCP_BACKUP_SA`.
3. Run `node scripts/oauth-consent.mjs --client-json <the downloaded Desktop client file>` on the Mac.
4. Set the remaining secrets with `gh secret set <NAME> -R lovelaceaml-hub/church-data-backup`, piping
   each value in from the Keychain so it is never shown.
5. First runs by hand:
   - `gh workflow run cloud-backup.yml -R lovelaceaml-hub/church-data-backup -f bootstrap=true`, then
     save the printed folder id as `GDRIVE_FOLDER_ID`.
   - `gh workflow run cloud-backup.yml -R lovelaceaml-hub/church-data-backup -f dry_run=true`
   - `gh workflow run cloud-backup.yml -R lovelaceaml-hub/church-data-backup`
   - `gh workflow run restore-rehearsal.yml -R lovelaceaml-hub/church-data-backup`
6. Put the schedules back (the two `schedule:` blocks removed by this change: `23 10 * * *` and
   `41 11 1 * *`). Leave `CLOUD_BACKUP_RECEIPT` at `off`. Let it run 3 or 4 nights next to the Mac job.
   Both may run together: they write to different Drive folders, and only the Mac sends the receipt.
7. Cutover, after 3 or 4 green nights: set `CLOUD_BACKUP_RECEIPT` to `on`, prove one on-demand receipt
   (`gh workflow run cloud-backup.yml -R lovelaceaml-hub/church-data-backup -f receipt=on`), then on the
   Mac write `{"sources":"plaud-only"}` to `config.local.json` in this repository's folder.

Rollback: delete `config.local.json` and set `CLOUD_BACKUP_RECEIPT` to `off`. The next night the Mac
backs up everything again.

## What it saves on the Mac

About 3 to 10 minutes of Node and Drive work each night. Nothing stays in memory between runs, so this
is a reliability gain (backups no longer need the Mac awake at 3:30 AM), not a memory one.
