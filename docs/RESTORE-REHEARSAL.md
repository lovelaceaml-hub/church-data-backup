# Restore rehearsal — evidence the backups actually work

*An untested backup is worse than none, because it makes you feel safe. This is the test.*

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

### Not yet rehearsed

The two Supabase databases had no connection string at the time of this rehearsal, so their
backup and restore path is written and unit-exercised but **not yet proven against real data**.
That rehearsal should be run as soon as Step 2 of the Setup Guide is done, and this page updated.
Until then, treat the Supabase half as unproven.
