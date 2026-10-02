# Creation Guide — how this was built and why

Built July 28, 2026. Recommendation 10 of the
[July 26 research brief](../../docs/WHAT-TO-BUILD-NEXT-2026-07-26.md) — the only item on the
Finish Line where the failure mode is losing real data that cannot be reconstructed.

## The decisions worth remembering

### No credit card was needed after all

The earlier cost memo concluded that backing up Firebase required enabling billing. That is true
of Firestore's **managed exports**, which write to Cloud Storage. It is not true of simply reading
every document through the ordinary API, which is what a backup of this size actually needs.

Measured: 1,056 documents across all four church databases. A nightly full read is about **2% of
the free daily quota**. The card question does not arise.

### Rows are not enough — the definitions come too

A rows-only dump restores data into tables that must already exist. The repo was assumed to hold
the definitions, and mostly it does. But the Academy Quiz depends on a `public.quiz_gen_log` view
that exists **only in the live database** and in no source file, so rebuilding from the repo alone
would produce a quiz app that cannot generate questions. The backup therefore captures column
definitions, constraints, views and sequences alongside the rows.

### Three outcomes, not two

A source that has never been configured is *pending*, not *failing*. If missing setup raised the
alarm, the Watchman would report the same thing every single morning until Anthony got round to
it — and a daily alarm for something you already know about is how a monitor teaches you to ignore
it. Outstanding setup lives on the Finish Line. A source that **is** configured and then breaks is
a real failure and does raise the alarm.

### What is deliberately not backed up

- **`vault`** — holds secrets in a form the database can decrypt. A backup is the wrong place for
  those.
- **`realtime.messages_*`** — daily throwaway partitions.
- **`auth.sessions` / `refresh_tokens` / `flow_state`** — live login state. Restoring it would
  resurrect stale sessions; people just sign in again. The **accounts** (`auth.users`,
  `auth.identities`) are kept, because losing those means re-inviting everyone.

### Session pooler, not the direct host

Supabase's `db.<ref>.supabase.co` host is IPv6-only. It works from some networks and not others,
which under launchd means a job that succeeds when you test it and fails at 3:30 AM. The script
rejects a direct-host connection string up front and says why, rather than failing mysteriously
later.

### Firestore authentication is the Firebase CLI account

The four Firestore projects are readable by the account already signed into the Firebase CLI, but
not by the Mac's unrelated Google Cloud ADC account. The reader therefore imports the pinned
`firebase-tools` package from this repo and refreshes the Firebase CLI account's Cloud Platform
token at runtime. No OAuth client secret or token is stored in source, and a missing CLI login
fails with the actionable command `firebase login`.

## What was reused rather than invented

Almost all of it, from
[Family budget/scripts/backup.mjs](../../Family%20budget/scripts/backup.mjs), which has run
nightly since July 16:

- the exact openssl invocation (`-aes-256-cbc -pbkdf2 -md sha256 -salt`), with the passphrase
  passed only through a named environment variable so it never appears on a command line or in
  `ps` output
- atomic write — encrypt to `.tmp`, `chmod 0600`, then rename
- the explicit `chmod 0700` on the directory, because `mkdir`'s mode is masked by umask and is a
  no-op when the directory already exists
- daily/weekly rotation with zero-padded names, so a lexical sort is a chronological sort
- complete offsite synchronization after local creation: three attempts, an atomic temp-file
  copy, SHA-256 verification, and catch-up of every retained `.enc` file
- fail-loud Drive handling: a failed heartbeat and non-zero exit while local encrypted files are
  preserved and local rotation pauses until offsite redundancy is restored
- `postgres.js`, already a dependency of three projects — no Homebrew, no Docker, no `pg_dump`

Two deliberate differences, both fixes:

1. **It writes a heartbeat.** The budget job does not, which is why it silently skipped the night
   of July 23 2026 and nobody noticed for four days. The same heartbeat was added to that job at
   the same time as this one was built.
2. **Rotation is per source.** Files are `daily-<date>-<source>.json.enc`, so a single global
   "keep 14" would delete five databases' history every night to make room for the sixth.

## Things a future maintainer should not undo

- **Do not make missing credentials a failure.** See "Three outcomes" above.
- **Do not remove the pagination loop in the cleanup path.** A one-shot list left 49 documents
  behind in a live project during the rehearsal. See [RESTORE-REHEARSAL.md](RESTORE-REHEARSAL.md).
- **Do not point the Firestore reader at top-level collections only.** None of the four apps uses
  subcollections today, so the recursion looks like dead code. It is insurance: the first time
  someone writes nested data, a top-level-only backup would silently stop being complete.
- **Do not write plaintext to disk, ever.** Encryption happens in the pipe to openssl. There is no
  intermediate unencrypted file, not even a temporary one.
- **Keep scratch restore table names below Postgres's 63-byte limit.** Long
  historical schema/table pairs need the stable digest suffix in
  `rehearsalTableName()`; otherwise Postgres can silently truncate two distinct
  source names to the same temporary table.

## October 2026: the Mac data job, and no more encryption

On October 2, 2026 a second job was added to this project: `scripts/mac-backup.mjs`
(`com.anthony.mac-data-backup`, 4:30 AM) backs up the data on this Mac that exists nowhere
else. It is a separate job, not part of `backup.mjs`, so a Mac-data failure can never turn the
church heartbeat red or block the LV Zion receipt; the two share the lock file and the offsite
verification code. The plan, an adversarial critique (2 blockers, 9 majors, 11 minors, all
accepted), six rounds of independent review and the Build log are in
[PLAN-mac-data-backup.md](PLAN-mac-data-backup.md).

Decisions worth remembering:

- **No encryption.** Asked whether the passphrase was saved anywhere off the Mac, Anthony asked
  why there was a passphrase at all, then chose plain copies for everything, the church backup
  included. His Google sign-in is now what protects the copies. The older encrypted church
  copies still open with the Keychain key.
- **Work data stays in the Work folder** because the storage policy says so, independent of
  encryption. A counts-only scan of every personal set (text, SQLite rows, git history) moved
  seventeen sources to the Work destination that a folder-name rule would have missed.
- **macOS `tar` was not trusted with files that change while being read** (measured: it zero-pads
  a shrinking file and truncates a growing one, silently). The archive stream is written by the
  job itself and re-reads any file that changed.
- **Uploaded means File Provider says uploaded**, not that a Drive item-id attribute exists
  (36 of 405 uploaded church files lacked it).
- **Git restores need neither GitHub nor the Mac:** a monthly full-history anchor plus nightly
  bundles built on it.
