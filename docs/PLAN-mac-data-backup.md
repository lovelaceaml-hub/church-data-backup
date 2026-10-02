# Mac Data Backup plan (extends church-data-backup)

Plan file: `/Users/anthony/Projects/church-data-backup/docs/PLAN-mac-data-backup.md` (committed in the planning chat on 2026-10-02).
Drafted 2026-10-02 from three read-only sweeps and a read of the project's code (AGENTS.md, README.md, docs/HANDOFF.md, scripts/backup.mjs, lib.mjs, sqlite.mjs, verify.mjs, restore.mjs, receipt.mjs, install.sh, the plist, the tests), STORAGE-POLICY.md, KEEPING-ORGANIZED.md, the optimumedicine-billing skill, Watchman's config and the fleet manifest. Nothing was changed while planning.

## What Anthony gets

Every night at 4:30 AM a second job in the church-data-backup project makes encrypted copies of the things on this Mac that exist nowhere else: app settings and job state, local databases (Preaching Companion pilot contacts, Personal Flow, AI Usage history, Browser Shield crawl state, the Codex app's automations), the exhibition panel files, AI-made images, code that never reached GitHub, Claude and Codex memories, and the OptimuMedicine work folders.

- Personal and church items go to `My Drive/Automation/Backups/mac-data`.
- Anything that is, or might be, OptimuMedicine work goes only to `My Drive/Work/OptimuMedicine/Backups/mac-work-data`.
- Google only ever sees locked `.enc` files with neutral names (set name and date). File names stay inside the encryption.
- The 3:30 AM church backup keeps working exactly as it does today.
- Watchman says something only if a night fails.

Six items depended on a choice. The controller settled three on 2026-10-02 (see Build log): Q3 no (the pre-scrub database stays on this Mac, because its content was removed on purpose), Q5 no (the AI OS notes say they stay on this Mac), Q6 yes (Personal Plaud's nightly copy moves to the Work destination, as the storage rules require). Q1 (recordings), Q2 (AI chat history) and Q4 (Mother's Love World renders) are Anthony's answers, recorded in the Build log; sets for a "no" are never built.

## Decisions made (technical, no input needed)

**D1. Separate job, same project.** A new entry script `scripts/mac-backup.mjs` and LaunchAgent `com.anthony.mac-data-backup` (daily 04:30), sharing `lib.mjs`, the passphrase, the kernel lock file and the offsite verification code. Why it does not go inside `backup.mjs`: a Mac-data failure must not turn the church heartbeat red or block the LV Zion backup receipt (which needs every church source complete), and a long first upload must not push the church run into its time limit. It takes the same lock file (`/Users/anthony/Backups/church-data/.backup.lock`, via `/usr/bin/lockf -k`), so the two jobs never write to Drive at the same time.

**D2. Work destination is Google Drive `My Drive/Work/OptimuMedicine/Backups/mac-work-data`, not OneDrive2-OptimuMedicine.** Reasons:
- (a) Anthony asked for Google Drive, and STORAGE-POLICY approves Work/OptimuMedicine for PHI under the 2026-09-22 waiver.
- (b) The work set also carries mixed church, personal and work material (AI memories, chat logs). That material does not belong in the employer's Microsoft 365 tenant, where company admins control retention and his access ends if he leaves.
- (c) The copy, retry and read-back code is proven against this exact Google Drive mount. OneDrive's mount behaves differently and its quota is unknown.
- (d) Drive has about 4,457 GiB free.

A runtime guard refuses to write a work set anywhere except under `Work/OptimuMedicine`, and refuses to write a personal set anywhere under `Work/`. Every set whose sensitivity is `phi-work` must be a work set. Mixed sets (AI memories, chats, The Room, the Mac move manifests) count as work.

**D3. Four capture methods, all streamed:**
- **tar.** Node walks the set's allowlist (with excludes and the secret guard) and hands the exact file list to `/usr/bin/tar` (bsdtar 3.5.3): `-c -f - -n --null -T - -C <home> --no-mac-metadata --no-xattrs --no-acls --no-fflags`. Node hashes the plaintext stream and gzips it for text-like sets. The stream then goes into the same `openssl enc -aes-256-cbc -pbkdf2 -md sha256 -salt -pass env:...` command that `encryptTo` uses, so nothing plaintext touches the disk. A large set can be split by file month (`partitionBy: "mtime-month"`, used for AI chat history), so old months upload once.
- **sqlite.** The existing `.backup` path from `scripts/sqlite.mjs` (a consistent snapshot under WAL, an integrity check, row counts). The snapshot then streams from its temp file through gzip into openssl, so a 313 MB database is never held in memory. As today, the temp file lives a few seconds in the per-user TMPDIR and is removed in `finally`. Browser Shield's database is copied while holding its own lock (`/usr/bin/lockf -k -t 600 ".../emergency-archive.sqlite3.lock"`). That lock works alongside its Python `fcntl.flock`.
- **git.** For repos holding work that is not on GitHub:
  - `git --no-optional-locks bundle create - --branches --not --remotes` (bundle written to stdout);
  - per worktree, `git diff --binary HEAD`;
  - untracked files from `git ls-files -z --others --exclude-standard` (50 MB cap per file).

  Everything is packed into one JSON document in memory, the same approach the Firestore and Postgres sources use, and encrypted with `encryptTo`. Every git call uses `--no-optional-locks`, so nothing is written into any repo. Each document is capped at 512 MB.
- **mirror.** For big, rarely changing media (recordings, AI images, concert packages). Each file is encrypted once into its own object with an opaque Drive name, `mirror-<set>-<20 hex HMAC of the path>-<version>.enc`. An encrypted index maps objects back to paths. Deleting a source file never deletes its Drive copy. An older version is removed only 60 days after its newer version is verified. Object counts stay in the hundreds, so the per-file ledger writes are fine.

**D4. Names never leak content.** Drive sees only set names and dates (for example `daily-2026-10-02-om-workspace.tar.gz.enc`), encrypted manifests (`...manifest.json.enc`) that list what is inside, and opaque mirror names. For work sets, console output, logs, heartbeats and receipts show counts and sizes only, never paths.

**D5. Retention without duplicate files.**
- **When a snapshot is written.** Only when the source fingerprint has changed. The fingerprint covers path, size, mtime, ctime, inode and mode of every file, plus the set's config. Static sets therefore upload once.
- **Nightly sets.** Drive keeps the newest 14 daily copies plus one per ISO week for the 8 weeks before those. This is the church job's 14 + 8 promise, but chosen from existing files instead of writing a second identical weekly copy (the H14 waste).
- **Weekly sets.** Keep 8.
- **Month partitions.** Keep 2 each.
- **When a weekly set is due.** When its newest snapshot is 7 days old, so a missed Sunday catches up the next night.

**D6. Deletion rules.**
- **Local copies.** Removed only after the file has been genuinely read back from Drive and macOS File Provider reports it uploaded (`NSURLUbiquitousItemIsUploadedKey`, read through `scripts/drive-state.mjs`). Corrected per Lane 0 finding 1: the item-id xattr `com.google.drivefs.item-id#S` is missing on 36 of 405 uploaded church files, so it is optional extra evidence only. The newest copy of each nightly set stays on the Mac for quick restores.
- **Old snapshots on Drive.** Removed only when every newer copy replacing them has a ledger row from a genuine read and an item id. Only file names this job creates are ever touched. Removed files go to Drive's trash, which keeps them for 30 days.
- **Mirror objects.** Never removed because a source file disappeared.

**D7. Verification** reuses `syncOffsite` per destination (its own local folder, Drive folder and ledger), with four additions:
- **Chunked hashing.** Hashing in 8 MiB chunks, because today's `fileDigest` reads the whole file and fails above 2 GiB.
- **Drive-only re-read slice.** For files no longer kept locally: 12 files and 2 GB a night, oldest first. Snapshots become due after 30 days, mirror objects after 90. Reading evicted files downloads them from the cloud, so this is genuine cloud verification, kept small because of the 2026-09-22 burst incident.
- **Upload check.** The item-id check described in D6.
- **Proof before done.** Every new encrypted file is decrypted, and its plaintext hash compared, before it counts as done.

**D8. Safety limits.**
- The offsite sync for each destination runs in a child process that the parent kills at its time limit. The church job's `withTimeout` cannot interrupt its synchronous sync (see Noticed).
- Time limits: 30 minutes per set, 60 minutes per destination sync.
- At most 4 GB of new data goes to Drive per night. Nightly sets always run; weekly, static and mirror work waits its turn. The first upload spreads over a few nights, and the Drive app's local cache drains between runs.
- Below 25 GB free disk, weekly and mirror work is skipped. Nightly sets still run while there is more than 12 GB free.

**D9. Secrets stay out.** Sets are allowlists of paths, never whole home folders. On top of that, a guard drops:
- **By file name:** `.env*` (not `*.example`), `*.pem`, `*.key`, `*.p12`, `id_*`, `token`, `*token*.json`, `auth.json`, `oauth_creds.json`, `credentials*`, `*secret*`, `push-keys.json`, `notify.json`, `*.runtime.env`, `deployment-secrets.json`, `database-connection.json`, `vercel-env-payload.json`, `initial-setup-codes.csv`, `config.json.bak-*`, `link-qr.png`, `.netrc`, `.npmrc`.
- **By folder:** `.ssh`, `.plaud`, `.supabase`, `.mcp-auth`, `.local/share/signal-cli`, `.image-studio`, `.claude/local-recovery`.
- **By content:** any text file under 1 MiB containing a private-key header or a known key shape (`sk-ant-`, `AKIA`, `ghp_`, `github_pat_`, `xox?-`, `AIza`).

The heartbeat counts held-back files. The dry run names them for personal sets only. A per-set allowlist handles false positives.

**D10. Passphrase.** The same Keychain item, `church-backup-passphrase`, read through a new `requirePassphrase()`. It never generates or overwrites a passphrase: if the Keychain read fails, the run fails loudly.

**D11. Monitoring.**
- **Heartbeat.** Job `mac-data-backup` in `/Users/anthony/Automation/heartbeats.jsonl`, with the same pre-offsite `ok:false` line and fatal-error handlers as the church job.
- **Registration.** In Watchman (30 hours) and in the fleet manifest.
- **Run receipt.** Counts, set names, encrypted-file digests and verification evidence (no paths), written locally to `/Users/anthony/Backups/mac-data/receipts/`.
- **LV Zion receipt endpoint.** Not used; it accepts only the church Preaching shape.

**D12.** The old `/Users/anthony/Projects/OptimuMedicine` project is archived by machine (tar), without any agent listing or opening its contents, as Anthony asked ("do not view the old project").

## The sets

Sizes are raw, measured with du on 2026-10-02, before gzip. HOME is `/Users/anthony`.

### Personal: Drive `My Drive/Automation/Backups/mac-data` (local staging `/Users/anthony/Backups/mac-data/personal`)

| Set | Method | When | Sources (HOME-relative) | Raw size |
|---|---|---|---|---|
| app-state | tar.gz | nightly when changed | Projects/my-memo-automation/companion/data (state.json, group-activity.json, online-mission.jsonl, inbox; never `token`); Projects/docs-scout/data/{state,ledger,guide-inbox,guide-build,video-queue}; tools/church-announcements/{state.json,pending.json,pending.json.bak-*,forwarding.json,summary-state.json,posts,attachments}; tools/song-ingest/state.json; Automation/{alerts,file-organizer,heartbeats.jsonl,fleet-status.json,fleet-ping-state.json}; .waple-to-music/state.json; Library/Application Support/wmc-pull/copied.json; Library/Scripts; LV Zion App/Accounts and Sign-in Plan.md; .codex/config.toml; .codex/hooks.json; Projects/logs (not *.log); uncommitted files of the projects-index repo (gitDirty: Projects) | about 17 MB |
| preaching-companion-db | sqlite | nightly | Projects/.runtime/preaching-companion-pilot/data/private-pilot.sqlite (never private-pilot.runtime.env) | 11 MB |
| personal-flow-db | sqlite | nightly | .personal-flow/personal-flow.db | 4 MB |
| codex-app-db | sqlite | nightly | .codex/sqlite/codex-dev.db | 5 MB |
| exhibition-panels | tar (no gzip) | nightly when changed | Projects/deliverables/exhibition-panels | 121 MB |
| ai-usage-db | sqlite | weekly | Projects/ai-usage-dashboard/data/usage.db | 313 MB |
| browser-shield-db | sqlite under its lock | weekly | Library/Application Support/Browser Shield/emergency-archive.sqlite3 | 71 MB |
| browser-shield-state | tar.gz | weekly | Browser Shield rebuild-ledger.json, reports, archive-reports (not archive-logs) | 4 MB |
| docs-scout-facts | tar.gz | weekly | Projects/docs-scout/data/facts | 31 MB |
| small-files | tar.gz | weekly | Projects/preaching/data; Projects/Finances (whole repo with .git, so its 3 held commits are kept); Projects/personal-flow/.quality-parity-state; Projects/personal-flow/bench; Projects/Archive/personal-appearance-guide/private; Projects/Archive/preaching-curriculum/curriculum/word-packets; Projects/worship-duty-app/worship-duties-commercial-poster-v2.jpg; Projects/Archive/lv-zion-ecosystem/LV_Zion_Prototype_Preview.png; Backups/family-budget-legacy-archive; Library/LaunchAgents; Library/Application Support/LinkRouter; Library/Application Support/LeftBar/config.json; Library/Application Support/PlaudTranscribe; .zprofile; .zshrc; .gitconfig; skills-lock.json | about 12 MB |
| personal-archives | tar.gz | weekly, static | Projects/mothers-love/docs/private; Projects/Archive/worktree-snapshots-2026-09-30; Projects/ai-usage-dashboard/data/usage.db.corrupt-1786047439030 (with -shm, -wal); the seven orphan `usage (N).db-wal/-shm` files | 184 MB |
| exhibition-panel-2 | tar (no gzip) | weekly, static | Projects/deliverables/exhibition-panel-2-concept | 199 MB |
| code-not-on-github | git | weekly when changed | repos Projects/worship-duty-app, Projects/household-budget-dashboard, Projects/Archive/AI_Project_Operating_System, Projects/preaching, Projects/.runtime/preaching-companion-pilot, Projects/ai-usage-dashboard, Projects (index), Projects/personal-flow (quality-parity worktree), Projects/mothers-love-world (lane worktrees film-U0, heroes-pilot, film-F1) | about 30 MB |
| media-libraries | mirror | weekly | Pictures/AI Images; Movies/AI Videos; Music/AI Audio; .codex/generated_images | 386 MB |
| concert-workspace | mirror | weekly | .codex/.chatgpt-projects/g-p-6ab5d4a7ab28819189d64c4be4891daa (321 files) | 645 MB |
| mlw-renders (Q4) | tar (no gzip), static | once | Mother's Love World renders not already on Drive (lanes concert-continuity, concert-proof, hosts, heroes-pilot, studio/renders) plus studio/models/raw | 1.6 GB |
| ai-os-notes (Q5) | tar.gz, static | once | Projects/Archive/AI_Project_Operating_System/local and ops | 5 MB |

### Work: Drive `My Drive/Work/OptimuMedicine/Backups/mac-work-data` (local staging `/Users/anthony/Backups/mac-data/work`)

| Set | Method | When | Sources | Raw size |
|---|---|---|---|---|
| om-workspace | tar.gz | nightly when changed | Projects/NEW OPTIMUMEDICINE, whole tree minus: .git, node_modules, .venv, __pycache__, .pytest_cache, .worktrees, test-results, .DS_Store; Reference Documents/MP Cloud Help Center (on GitHub OM-RCM and OneDrive2); and the three om-archives folders. This also picks up the 126 uncommitted tracked edits and 9 new files, plus any new PHI folder automatically | about 160 MB |
| om-rcm-git | git | nightly when changed | OM - Revenue Cycle Management: unpushed lane branches (49 commits today, up from 27 during the sweep) plus every worktree's uncommitted edits and untracked files | about 10 MB |
| om-rcm-runs | tar.gz | nightly when changed | OM - Revenue Cycle Management/docs/runs | 2 MB |
| ai-memory | tar.gz | nightly when changed | .claude/projects/*/memory; .claude/plans; .claude/scheduled-tasks/om-reporting-next-plan; .codex/memories; .codex/memories_v2 (with its local .git); .codex/plans | 7 MB |
| om-archives | tar.gz | weekly, static | NEW OPTIMUMEDICINE/Insurance Payment Archive; NEW OPTIMUMEDICINE/HSMA Remit Project; NEW OPTIMUMEDICINE/Reports Project/workbooks | 277 MB |
| om-history | tar.gz | weekly, static | Projects/OptimuMedicine except Notes (Notes is already in OneDrive2); read by tar only, never listed or opened | about 60 MB |
| work-misc | tar.gz | weekly when changed | Projects/personal-plaud/scripts/export_optimumedicine_notes.py; Projects/personal-plaud/data/optimumedicine_scan.json and .md; .codex/.chatgpt-projects/g-p-6a7baaca6c6081918bf25b3b02c9d6ca (HMSA set); Projects/the-room/data (not scratch, not launchd.log); Library/Application Support/Anthony (move and recovery manifests) | 32 MB |
| plaud-audio (Q1) | mirror | weekly | Projects/personal-plaud/data/audio, minus the 6 recordings already in Drive Automation/Backups/personal-plaud-audio (matched by name and size) | 6.0 GB |
| plaud-transcripts-july (Q1) | tar (no gzip), static | once | Plaud Transcripts | 2.4 GB |
| ai-chat-history (Q2) | tar.gz partitioned by month | weekly (open month); closed months once | Claude Chat Archive; .codex/sessions; .codex/archived_sessions; .codex/session_index.jsonl; .gemini/antigravity/conversations; .gemini/antigravity/brain; .gemini/antigravity-backup (Codex thread databases left out) | 8.4 GB |
| plaud-prescrub-db (Q3) | sqlite, static | once | Projects/personal-plaud/data/pre-scrub-2026-07-31.db | 15 MB |
| personal-plaud-db (Q6) | sqlite | nightly | Projects/personal-plaud/data/personal-plaud.db, moved here from the church job | 47 MB |

## Left out on purpose (full list in the excluded output)

- **Secrets and sign-in data:** all key, token and session files, as Anthony asked.
- **Rebuildable:** build output and caches, Unreal lane data, AI tool installs, downloaded documentation, the dev copy of Personal Plaud, app caches.
- **Already protected elsewhere:**
  - church cloud databases and personal-plaud.db (church job);
  - Money Desk (its own daily encrypted Drive copy);
  - the Docs Scout archive (Drive mirror);
  - Desktop, Documents and Photos (iCloud);
  - both OneDrives;
  - tracked code (GitHub);
  - OM-RCM code (GitHub) and data (OneDrive2);
  - Browser Shield and Zoom output (written straight to Drive);
  - Plaud Inbox (duplicates of the app library).
- **Duplicate:** `~/.claude/projects` raw transcripts (covered by the Chat Archive).

## Drive space

| Group | First upload | Kept on Drive | Growth per month |
|---|---|---|---|
| Personal nightly (app-state, 3 small databases, exhibition panels) | 0.16 GB | 0.4 to 3 GB | flat |
| Personal weekly and static | 0.85 GB | 1.5 to 4 GB | flat |
| Personal mirrors (AI media, concert packages) | 1.05 GB | 1.05 GB plus new media | about 0.1 GB |
| Work nightly (OM workspace, OM-RCM git and runs, AI memory) | 0.18 GB | 0.5 to 3.7 GB | flat |
| Work weekly and static | 0.37 GB | 0.4 to 0.7 GB | flat |
| **Base total (no answers needed)** | **about 2.6 GB** | **about 4 to 13 GB** | **under 0.5 GB** |
| If all six answers are yes (recordings 6.0, July folder 2.4, chats 8.4, renders and models 1.6, the rest under 0.1) | 18.4 GB | about 19 to 21 GB | about 1 to 2 GB (new chats and recordings) |
| **Everything** | **about 21 GB** | **about 23 to 34 GB** | **about 1.5 to 2.5 GB** |

Sizes are measured before gzip, so text-heavy sets (chats, memories, CSV, databases) will take less. Drive has about 4,457 GiB free (the Drive app's cached account record, refreshed around 02:06 UTC on 2026-10-02), so even 60 GB after a year is about 1 percent. The 4 GB nightly cap means everything uploads in about 6 nights; the base sets need 1 night.

The Mac keeps about 0.3 GB of encrypted copies once seeding is done, plus up to 4 GB extra while a night's new data is uploading. There is 58 GB free today, and Watchman warns at 20 GB.

## Anthony's part

1. Answer the six questions.
2. Before go-live (Section 7 gate, Lane 0 finding 2): confirm the passphrase `church-backup-passphrase` is saved somewhere off this Mac (Apple Passwords or 1Password, SETUP-GUIDE step 1). Without it the Drive copies cannot be opened after losing the Mac.
3. Only if Section 7 finds that macOS blocks the job from reading Pictures, Movies or Music: allow it in System Settings. Agents cannot change security settings.

## How to run this plan

Runner: fresh-chats. Recommended mode: **Steps** (one section per fresh chat). Sections 3 and 4 may run as two parallel lanes in separate worktrees after Section 2. Every other section runs in order. Lane 0 launches alongside Section 1 and never blocks it. Shared files (`scripts/lib.mjs`, `package.json`, `test/_isolate.mjs`, `scripts/mac-backup.mjs`) have one owner per section, as listed.

Rules for every section:
- Work in `/Users/anthony/Projects/church-data-backup`.
- Never open live records, PHI file contents or backup contents. Metadata and synthetic fixtures only.
- Tests import `test/_isolate.mjs` before `scripts/lib.mjs` or any `scripts/mac-*.mjs` module.
- Commit and push at the end of each section.
- Append a Build log line.

### Lane 0: Adversarial plan critique
Setup: frontier · high (fallback: frontier · high) · Lane: Claude (read-only critic) · Review: none
  Claude: Opus 5.5 · high  (fallback: Opus 5.5 · medium)
  Codex:  gpt-6-astra · high  (fallback: gpt-6-sol · high)
  Antigravity: gemini-3.1-pro-high · high  (fallback: gemini-3.7-flash-high · high)
Worktree: none (read-only)
Depends on: none (launch with Section 1)
Agents: none
Reviewers: n/a

**Brief.** Read this plan and the project code, then argue against the plan. Look for:
- missing decisions;
- unsafe assumptions, especially PHI routing, the deletion rules, the Drive item-id upload signal, TCC access under launchd, and bsdtar behavior on files that change while being read;
- acceptance criteria that cannot be tested;
- scope creep and rollback gaps;
- sections too vague for a fresh executor.

Read-only. Never open source data, backups or PHI. Findings go to the active section chat. Accepted findings become revised sections; rejected material concerns are recorded in the Build log.

### Section 1: Shared streaming, retention and verification plumbing
Setup: frontier · high (fallback: balanced · high) · Lane: Claude · Review: controller + independent
  Claude: Opus 5.5 · high  (fallback: Opus 5.5 · medium)
  Codex:  gpt-6-astra · high  (fallback: gpt-6-sol · high)
  Antigravity: gemini-3.1-pro-high · high  (fallback: gemini-3.7-flash-high · high)
Worktree: shared, single writer (/Users/anthony/Projects/church-data-backup)
Depends on: none
Agents: none
Reviewers: controller=Claude Opus 5.5 · high; independent=gpt-6-sol · high · read-only (code diff only, no data)
Hygiene: Gemini 3.8 Flash (Low) sweep before review

Why the independent review: this section touches the verification code that decides when backups get deleted, and the proven church job shares it.

**Owns:**
- `scripts/lib.mjs` (additions only; `fileDigest` and `heartbeat` get backward-compatible options);
- `test/_isolate.mjs` (add `MAC_*` pins);
- new tests `test/mac-lib-streaming.test.mjs`, `test/mac-retention.test.mjs`, `test/mac-offsite-only.test.mjs`;
- `docs/PLAN-mac-data-backup.md`.

**Must not touch:** `scripts/backup.mjs`, `receipt.mjs`, `firestore.mjs`, `supabase.mjs`, `restore.mjs`, `verify.mjs`, `launchagent/`, live folders, the Drive mount.

**Do:**
1. Confirm the baseline: `git -C /Users/anthony/Projects/church-data-backup status --short` is clean at 19e675b (or re-record it in the Build log), and `npm test && npm run test:receipt` is green. Note the test count.
2. `fileDigest(filePath, readFile = fs.readFileSync)`: when readFile is the default, hash in 8 MiB chunks with `fs.openSync`/`fs.readSync`. When readFile is injected, behave exactly as today, so every existing test keeps its seam.
3. `heartbeat(ok, detail, { job = JOB, target } = {})`.
4. `encryptStreamTo(finalPath, readable, pass, { signal })` returns `{ plaintextSha256, plaintextBytes, encryptedBytes }`. Use the same openssl arguments as `encryptTo`. Write `.tmp`, chmod 0600, then rename. On error or abort, kill openssl and remove `.tmp`.
5. `decryptStream(inputPath, pass)` returns `{ stream, done }`. `done` rejects on a non-zero exit.
6. `requirePassphrase()`: reads `BACKUP_PASSPHRASE` or the Keychain. Never generates; throws code `PASSPHRASE_UNAVAILABLE`.
7. `selectRetention(entries, { daily = 14, weekly = 8, latest })`, for one set or one partition. Entries are `{ name, date }`. Returns `{ keep, drop }` (newest `daily` kept, plus the newest file in each of the `weekly` ISO weeks before them; `latest` alone means keep the newest N).
8. `driveItemId(file, { exec })`: `/usr/bin/xattr -p com.google.drivefs.item-id#S <file>`, returning `""` when the attribute is absent.
9. `pruneOffsite({ offsiteDir, ledgerPath, ownsName, groups, isUploaded })`. It deletes only names that `ownsName()` accepts, and only when every newer file kept in that group has a ledger row and `isUploaded` is true. It removes the deleted files' ledger rows with `saveLedgerAtomic(path, { name: null })`.
10. `reverifyOffsiteOnly({ offsiteDir, ledgerPath, localDir, ownsName, maxFiles = 12, maxBytes = 2 GiB, minAgeMs, now, readFile, statFile, fileAttempts, waitSync })`. Re-reads Drive files that have no local copy, oldest `verifiedAt` first, with the same transient-error retries as `syncOffsiteOnce`. Returns `{ read, bytes, mismatches, oldestDays }`. A mismatch is reported; the ledger row is never rewritten.
11. `runUnderLock({ lockFile, script, argv, envFlag, waitSeconds })` via `/usr/bin/lockf -s -k -t <waitSeconds>`.

**Acceptance:**
- Every pre-existing test passes unchanged, and `npm run backup:dry` still reports the 6 church sources.
- A 2.2 GiB sparse file hashes correctly with resident memory under 200 MB (opt-in large test).
- A stream-encrypted file decrypts with both `decryptFrom` and the plain openssl command. A listing poll during and after the test shows no plaintext file in the test root.
- Retention tests cover: 40 consecutive days, gaps, two runs on the same day, and names belonging to other jobs being ignored.
- `pruneOffsite` never deletes when a newer copy lacks a ledger row or an item id. It never deletes a church-data name or an unknown name.
- `reverifyOffsiteOnly` honors both caps and reads oldest first.
- `requirePassphrase` never calls `security add-generic-password` (checked with an injected exec spy).

**Verify:**
- `cd /Users/anthony/Projects/church-data-backup && npm test && npm run test:receipt && npm run backup:dry`
- `MAC_BACKUP_LARGE_TESTS=1 node --test test/mac-lib-streaming.test.mjs`

### Section 2: Set catalog, source walker, secret and routing guards, dry run
Setup: frontier · high (fallback: balanced · high) · Lane: Claude · Review: controller + independent
  Claude: Opus 5.5 · high  (fallback: Opus 5.5 · medium)
  Codex:  gpt-6-astra · high  (fallback: gpt-6-sol · high)
  Antigravity: gemini-3.1-pro-high · high  (fallback: gemini-3.7-flash-high · high)
Worktree: shared, single writer
Depends on: Section 1
Agents: none
Reviewers: controller=Claude Opus 5.5 · high; independent=gpt-6-sol · high · read-only
Hygiene: Gemini 3.8 Flash (Low) sweep before review

**Owns:**
- `scripts/mac-sets.mjs`
- `scripts/mac-walk.mjs`
- `scripts/mac-backup.mjs` (dry run only in this section)
- `package.json` (scripts `mac`, `mac:dry`, `test:large`)
- `test/mac-sets.test.mjs`, `test/mac-walk.test.mjs`

**Do:**
1. `mac-sets.mjs` exports two things:
   - `DESTINATIONS`, resolved from env:
     - `MAC_BACKUP_DIR` (default `/Users/anthony/Backups/mac-data`);
     - `MAC_BACKUP_OFFSITE_ROOT` (default: STORAGE-PATHS `googleDriveMyDrive`);
     - personal offsite `Automation/Backups/mac-data`;
     - work offsite `Work/OptimuMedicine/Backups/mac-work-data`;
     - each one overridable with `MAC_BACKUP_PERSONAL_OFFSITE` / `MAC_BACKUP_WORK_OFFSITE`.
   - `SETS`, exactly as in the tables above. Each set has `{ name, destination, kind, cadence, compress, sources, exclude, partitionBy, sqlite: { db, lock }, git: { repos }, mirror: { settleHours, skipIfOnDrive }, sensitivity, enabledBy }`. Answer-gated sets carry `enabledBy: "Q1"` through `"Q6"` and stay off.
2. Sources are HOME-relative, and `MAC_BACKUP_HOME` overrides HOME for tests. A source can be:
   - a path;
   - a one-segment `*` glob;
   - `{ gitDirty: "<repo>" }`: the modified and untracked files from `git --no-optional-locks status --porcelain=v1 -z --untracked-files=all`, 50 MB per-file cap.
3. `walkSet(set, opts)` returns `{ files: [{ rel, size, mtimeMs, ctimeMs, ino, mode, type }], heldBack, excludedRegenerable, unreadable: [{ rel, code }], partitions, fingerprint }`. It skips sockets, FIFOs and devices, records symlinks without following them, and never descends into a symlinked folder.
4. Apply the secret guard from D9. Apply the default rebuildable excludes (node_modules, .venv, __pycache__, .pytest_cache, .next, .build, dist, .worktrees, test-results, .DS_Store, *.log) unless a set opts out. ai-memory keeps `.codex/memories_v2/.git`.
5. `assertDestinationAllowed(set, offsiteDir)` enforces D2, using `fs.realpathSync` on the folder's parent.
6. `node scripts/mac-backup.mjs --dry-run` prints one line per set:
   - name, destination, kind, cadence;
   - `enabled`, or `waiting for answer Qn`;
   - file count, bytes;
   - held back (secret), excluded (rebuildable), unreadable;
   - `due`, or `unchanged since <date>`.

   `--paths` lists file paths for personal sets only. The command exits 1 if any enabled set is unreadable or resolves to nothing. It writes nothing and does not touch the Keychain.

**Acceptance:**
- Catalog invariants are tested:
  - set names are unique;
  - every `phi-work` set goes to work;
  - work resolves under `Work/OptimuMedicine` and personal under `Automation/Backups`;
  - no source sits under Desktop, Documents, Downloads, Library/Mobile Documents or Library/CloudStorage;
  - every secret file named in the sweep, recreated by relative name with harmless content in a synthetic home, is excluded;
  - key-shaped test strings are assembled at runtime, so the repo holds no key-looking text.
- Walker tests cover: a symlink loop; a chmod 000 file reported as unreadable; a socket skipped; the fingerprint changing on touch and staying equal otherwise; gitDirty listing modified and untracked files only.
- On the live Mac, `npm run mac:dry` lists every enabled set with sizes within plus or minus 25 percent of this plan's tables.

**Verify:**
- `npm test`
- `npm run mac:dry`
- `npm run mac:dry -- --paths | grep -i -E "optimumedicine|revenue cycle"` prints nothing.

### Section 3: Snapshot writers (tar, sqlite, git) and manifests
Setup: frontier · high (fallback: balanced · high) · Lane: Claude · Review: controller
  Claude: Opus 5.5 · high  (fallback: Opus 5.5 · medium)
  Codex:  gpt-6-astra · high  (fallback: gpt-6-sol · high)
  Antigravity: gemini-3.1-pro-high · high  (fallback: gemini-3.7-flash-high · high)
Worktree: /Users/anthony/.claude/worktrees/mac-data-backup/S3 if run in parallel with Section 4, otherwise shared
Depends on: Sections 1 and 2
Agents: none
Reviewers: controller=Claude Opus 5.5 · high; independent=none
Hygiene: Gemini 3.8 Flash (Low) sweep before review

**Owns:**
- `scripts/mac-snapshot.mjs`
- `scripts/sqlite.mjs` (add `snapshotSqliteFile`; `dumpSqlite` and `inspectSqliteBuffer` unchanged)
- `test/mac-snapshot-tar.test.mjs`, `test/mac-snapshot-sqlite.test.mjs`, `test/mac-snapshot-git.test.mjs`

**Do:**
1. `writeTarSnapshot(set, walk, { home, outDir, date, pass, signal, partition })`, following D3.
   - File names: `daily-<UTC date>-<set>[.m<YYYY-MM>].tar[.gz].enc`, plus a sidecar `...manifest.json.enc`.
   - The manifest holds: `kind: "mac-tar"`, version 1, set, partition, takenAt, entries `[rel, size, mtimeMs]`, plaintextSha256, plaintextBytes, vanished, changedDuringRead, and the held-back count.
2. bsdtar stderr handling: a file that vanished is a warning. "Permission denied", "Operation not permitted" and any other error fail the set. Re-stat each file after archiving to mark changedDuringRead.
3. `writeSqliteSnapshot`:
   - `snapshotSqliteFile(dbPath, { lock })` runs `.backup`, `integrity_check` and counts, and returns `{ tmpPath, integrityOk, tables, rows, cleanup }`.
   - The temp file is streamed through gzip into `encryptStreamTo`.
   - The manifest kind is `mac-sqlite`.
   - A failed integrity check still saves the file (as the church job does) and marks the set failed.
4. `writeGitSnapshot` builds the JSON `{ kind: "mac-git", version: 1, repos: [{ rel, refs, bundleBase64, worktrees: [{ rel, head, patch, untracked: [{ rel, mode, base64 }] }] }] }` and encrypts it with `encryptTo`. Hard cap 512 MB. A repo with nothing unpushed and no dirty worktree contributes refs only.
5. `checkSnapshot(encPath, manifestPath, pass)`:
   - decrypts as a stream and gunzips when needed;
   - checks that the plaintext hash equals plaintextSha256;
   - for tar, also pipes into `/usr/bin/tar -t -f -` and compares entry counts;
   - for git, parses the JSON and runs `git bundle list-heads` on each bundle fed through stdin.
6. `shouldWrite(set, partition, fingerprint, state)` skips sets whose fingerprint has not changed.

**Acceptance:**
- **Round trip.** A synthetic folder decrypts and extracts with bsdtar into a scratch folder that is byte-identical to the source. The folder includes spaces, apostrophes, unicode, 200-character paths, empty files, empty folders and symlinks.
- **No plaintext on disk.** No plaintext file appears in the test root during a run (checked by a listing poll). The only exception is the documented SQLite temp in TMPDIR, and that is gone afterwards even when the run throws.
- **Changing files.** One file growing and one shrinking during archiving: the archive is still valid, both are counted in changedDuringRead, and the set is ok.
- **WAL database.** A WAL-mode database with uncheckpointed rows: the snapshot includes them and the integrity check passes.
- **Git.** Fixture: a synthetic bare remote and a clone with 2 unpushed commits, a dirty worktree, untracked files and an ignored build folder. Expected:
  - the bundle fetches into a fresh clone of the bare remote;
  - the patch passes `git apply --check`;
  - untracked files are present and the ignored folder is absent;
  - a before and after listing of each `.git` (paths, sizes, mtimes) is identical.
- **Fingerprint skip.** An unchanged fingerprint writes nothing; touching one file writes a new snapshot.

**Verify:** `npm test`

### Section 4: Mirror writer
Setup: frontier · high (fallback: balanced · high) · Lane: Claude · Review: controller
  Claude: Opus 5.5 · high  (fallback: Opus 5.5 · medium)
  Codex:  gpt-6-astra · high  (fallback: gpt-6-sol · high)
  Antigravity: gemini-3.1-pro-high · high  (fallback: gemini-3.7-flash-high · high)
Worktree: /Users/anthony/.claude/worktrees/mac-data-backup/S4 if run in parallel with Section 3, otherwise shared
Depends on: Sections 1 and 2
Agents: none
Reviewers: controller=Claude Opus 5.5 · high; independent=none
Hygiene: Gemini 3.8 Flash (Low) sweep before review

**Owns:** `scripts/mac-mirror.mjs`, `test/mac-mirror.test.mjs`

**Do:**
1. `planMirror(set, walk, state, { budgetBytes, now, settleHours, onDrive })` picks files that are:
   - not yet mirrored at their current version;
   - unchanged for at least `settleHours` (default 24);
   - taken oldest first, within the budget.

   It skips files whose name and size match a file in `skipIfOnDrive` (the Drive personal-plaud-audio folder; stat only).
2. Object name: `mirror-<set>-<hmac20>-<ver>.enc`.
   - The HMAC is SHA-256, keyed with a value derived from the passphrase plus a fixed label.
   - `ver` is base36 of the size and the mtime in seconds.
3. `writeMirrorObject` streams the source through a hash into `encryptStreamTo`, then re-stats the source. If the file changed during the copy, the object is discarded and retried the next night.
4. The encrypted index `daily-<date>-<set>.index.json.enc` maps path, size, mtimeMs, object, plaintextSha256, firstSeen and supersededAt. The local state file stores only hashed keys, never paths.
5. `supersededForRemoval(state, ledger, isUploaded, now)` returns objects that were superseded more than 60 days ago and whose replacement is verified and uploaded. It never returns an object just because its source file was deleted.

**Acceptance:**
- No object name contains any part of a source file name (tested with distinctive fixture names).
- A second run does not re-encrypt unchanged files.
- A changed file gets a new version. The old version is listed for removal only 60 days after the new one is verified.
- The budget stops planning at the cap. A single file larger than the cap is allowed only as the first item of a night.
- Losing the local state does not cause re-uploads, because names are deterministic and are already present on Drive with ledger rows.
- The index decrypts to the right map, and restoring one object reproduces the source bytes.

**Verify:** `npm test`

### Section 5: Nightly runner, offsite child process, retention and heartbeat
Setup: frontier · high (fallback: balanced · high) · Lane: Claude · Review: controller + independent
  Claude: Opus 5.5 · high  (fallback: Opus 5.5 · medium)
  Codex:  gpt-6-astra · high  (fallback: gpt-6-sol · high)
  Antigravity: gemini-3.1-pro-high · high  (fallback: gemini-3.7-flash-high · high)
Worktree: shared, single writer (merge the Section 3 and 4 worktrees first)
Depends on: Sections 3 and 4
Agents: none
Reviewers: controller=Claude Opus 5.5 · high; independent=gpt-6-sol · high · read-only
Hygiene: Gemini 3.8 Flash (Low) sweep before review

Why the independent review: this section holds the deletion logic.

**Owns:**
- `scripts/mac-backup.mjs` (the real run)
- `scripts/mac-offsite.mjs`
- `scripts/mac-receipt.mjs`
- `test/mac-runner.test.mjs`
- `package.json` (`mac:status`)

**Run order:**
1. Lock: `runUnderLock` on `MAC_BACKUP_LOCK_FILE` (default: the church lock file). Wait up to 60 minutes, then fail with "lock busy".
2. `requirePassphrase()`.
3. Free-disk check.
4. Snapshot phase, each set with a 30-minute timeout and `checkSnapshot`, in this order:
   - nightly sets, both destinations;
   - due weekly and static sets;
   - mirror work, within the budget.
5. `heartbeat(false, "offsite phase started", { job: "mac-data-backup" })`.
6. For each destination, spawn `node scripts/mac-offsite.mjs --dest personal|work`. The child runs `syncOffsite` with that destination's local folder, Drive folder and ledger, then the item-id checks, then `reverifyOffsiteOnly`. The parent kills it at 60 minutes and records "offsite phase timed out".
7. Local cleanup per D6.
8. Drive pruning per D5 and D6, then mirror superseded removal.
9. Write the receipt and the final heartbeat. Exit 1 on any failure.

**The heartbeat is red (ok:false) when:**
- any enabled set failed;
- either destination's sync is not ok;
- a file still has no Drive item id 48 hours after being copied;
- a Drive-only re-read finds a mismatch;
- any file of this job was last genuinely read more than 120 days ago;
- budgeted work was skipped for disk space 3 nights running;
- the lock was busy.

"Seeding: X GB left" on its own is ok:true.

**Heartbeat detail.** Counts only, for example: "17/17 sets ok (9 unchanged) · personal 41 verified · work 23 verified · seeding 1.2 GB left · 0 awaiting upload". Never a path or file name.

**Flags:**
- `--dry-run`
- `--only <set,...>`
- `--deep-verify`: re-reads every Drive file of this job, capped by `MAC_BACKUP_DEEP_MAX_GB` (default 100).

**Env overrides.** All are pinned by `test/_isolate.mjs`:
- `MAC_BACKUP_DIR`
- `MAC_BACKUP_HOME`
- `MAC_BACKUP_OFFSITE_ROOT`
- `MAC_BACKUP_PERSONAL_OFFSITE`
- `MAC_BACKUP_WORK_OFFSITE`
- `MAC_BACKUP_HEARTBEAT`
- `MAC_BACKUP_LOCK_FILE`
- `MAC_BACKUP_UPLOAD_BUDGET_MB` (4096)
- `MAC_BACKUP_MIN_FREE_GB` (25)
- `MAC_BACKUP_SET_TIMEOUT_MS`
- `MAC_BACKUP_OFFSITE_TIMEOUT_MS`
- `MAC_BACKUP_VERIFY_SLICE` (12)
- `MAC_BACKUP_REVERIFY_MAX_BYTES`

**Acceptance.** All tests run in a synthetic home, with fake Drive folders and an injected item-id function.
- The first run seeds within budget, the second continues, and the third reports seeding done. Nightly sets run every time.
- Work-set files only ever appear under the fake `Work/OptimuMedicine` folder, and personal files only under `Automation/Backups`. The church test folders stay empty.
- A local file is deleted only after it has a ledger row and an item id. The newest copy of each nightly set stays local.
- A simulated 40 days of pruning keeps exactly:
  - 14 daily plus 8 weekly copies per nightly set;
  - 8 per weekly set;
  - 2 per partition.

  It never touches files without a ledger row or with names it does not own.
- A hanging offsite child is killed at the timeout, the heartbeat says so, and no `.tmp` is left behind.
- The heartbeat detail contains no "/" and no source file name.
- A missed Sunday: weekly sets run the next night.
- Disk guard: below 25 GB, weekly and mirror work is skipped while nightly sets still run. Three skipped nights turn the heartbeat red.

**Verify:**
- `npm test`
- `npm run mac:dry`

### Section 6: Verify and restore tools
Setup: frontier · high (fallback: balanced · high) · Lane: Claude · Review: controller
  Claude: Opus 5.5 · high  (fallback: Opus 5.5 · medium)
  Codex:  gpt-6-astra · high  (fallback: gpt-6-sol · high)
  Antigravity: gemini-3.1-pro-high · high  (fallback: gemini-3.7-flash-high · high)
Worktree: shared, single writer
Depends on: Section 5
Agents: none
Reviewers: controller=Claude Opus 5.5 · high; independent=none
Hygiene: Gemini 3.8 Flash (Low) sweep before review

**Owns:**
- `scripts/mac-verify.mjs`
- `scripts/mac-restore.mjs`
- `test/mac-restore.test.mjs`
- `package.json` (`mac:verify`, `mac:restore`)

**Do:**
1. `mac-verify`
   - By default it checks the newest snapshot per set and partition. Options: `--all`; `--set <name>`; `--offsite <n>`, which also checks n Drive copies.
   - It uses `checkSnapshot`. For mirrors, it decrypts the newest index plus n sample objects and compares hashes.
   - Work sets print counts only.
2. `mac-restore --rehearse <file.enc>` restores into `/Users/anthony/Backups/mac-data/rehearsal/<stamp>/` (mode 0700, with a marker file) and nowhere else. It refuses a target inside any source root.
   - **tar:** extracted with `bsdtar -x`.
   - **sqlite:** written out as a `.db`, followed by `integrity_check` and counts.
   - **git:** `git clone --no-local` of the live repo into the scratch folder, fetch the bundle into `refs/remotes/backup/*`, run `git apply --check` on each patch, and write the untracked files beside it.
   - **mirror:** `--set <name>` plus `--match <text>` (personal sets) or `--object <index number>` (work sets).
   - `--list` shows manifest entries for personal sets and counts for work sets.
   - `--clean-rehearsal` removes only folders that carry the marker.
3. There is no live-overwrite mode. Putting files back in their real place stays a manual copy from the rehearsal folder, approved by Anthony and described in USER-MANUAL.

**Acceptance:**
- Every kind round-trips in tests: tar, partitioned tar, sqlite, git and mirror.
- Restore refuses any target that is not a scratch folder.
- Work-set listings print no paths.

**Verify:** `npm test`

### Section 7: Go live
Setup: frontier · high (fallback: frontier · high) · Lane: Claude · Review: controller + independent
  Claude: Opus 5.5 · high  (fallback: Opus 5.5 · medium)
  Codex:  gpt-6-astra · high  (fallback: gpt-6-sol · high)
  Antigravity: gemini-3.1-pro-high · high  (fallback: gemini-3.7-flash-high · high)
Worktree: shared, single writer
Depends on: Section 6
Agents: none
Reviewers: controller=Claude Opus 5.5 · high; independent=gpt-6-sol · high · read-only (reviews code, logs and counts only, never data)
Hygiene: Gemini 3.8 Flash (Low) sweep before review

**Owns:**
- `launchagent/com.anthony.mac-data-backup.plist`
- `scripts/install-mac.sh`
- `/Users/anthony/Projects/watchman/config.json`
- `/Users/anthony/.claude/scripts/fleet-manifest.json`
- `docs/RESTORE-REHEARSAL.md` (new entry)

**Must not touch:** the church LaunchAgent, `scripts/install.sh`, `scripts/backup.mjs`.

**Do:**
1. **Plist.** Modeled on the church one:
   - the same `/bin/sh` nvm PATH line, then `exec node scripts/mac-backup.mjs`;
   - WorkingDirectory: the project folder;
   - StartCalendarInterval 04:30;
   - Nice 5, LowPriorityIO true;
   - log at `/Users/anthony/Library/Logs/mac-data-backup/backup.log`.
2. **install-mac.sh** mirrors `install.sh`: copy the plist, chmod 600, bootout then bootstrap, and print the kickstart and log commands.
3. **Watchman.**
   - Add `"mac-data-backup": 30` to `expected_intervals_hours` and `"mac-data-backup": "com.anthony.mac-data-backup"` to `job_to_label`.
   - Run `cd /Users/anthony/Projects/watchman && /usr/bin/python3 test_watchman.py && /usr/bin/python3 watchman.py --dry-run`.
4. **Fleet manifest.**
   - Add `{ "label": "com.anthony.mac-data-backup", "evidence": { "kind": "heartbeat", "path": "/Users/anthony/Automation/heartbeats.jsonl", "job": "mac-data-backup" }, "cadence_minutes": 1440, "stale_after_minutes": 1800 }`.
   - Check it with `bash /Users/anthony/.claude/scripts/fleet-health.sh --manifest /Users/anthony/.claude/scripts/fleet-manifest.json --status-out <scratchpad>/fleet.json`.
5. **Prove launchd can read every source.**
   - Create a temporary one-shot LaunchAgent `com.anthony.mac-data-backup.probe` that runs `node scripts/mac-backup.mjs --dry-run`, with its own log.
   - Bootstrap it, kickstart it, read the log, then bootout and delete the probe plist.
   - If macOS blocks Pictures, Movies or Music, stop and tell Anthony. Granting access is his System Settings step. Continue with those sets switched off.
6. **Install:** `bash /Users/anthony/Projects/church-data-backup/scripts/install-mac.sh`
7. **First real run under launchd:** `launchctl kickstart -k gui/$(id -u)/com.anthony.mac-data-backup`. Follow the log, then check:
   - the heartbeat line is ok;
   - both Drive folders hold only `.enc` names (list names only);
   - ledger rows are written;
   - Drive item ids appear;
   - `npm run mac:verify -- --offsite 3` passes.
8. **Rehearse on real files.** One restore rehearsal per kind: personal tar, work tar, sqlite, git, mirror. Compare counts to the manifest, then run `--clean-rehearsal`. Record the results in `docs/RESTORE-REHEARSAL.md`, counts only for work sets.
9. **Next morning, check that:**
   - the church heartbeat is still ok with 6/6 sources and the receipt delivered;
   - mac-data-backup is ok;
   - the Watchman dry run and the fleet check are green.

**Acceptance:** everything above. Any red stops the section and goes into the Build log.

**Rollback:** `launchctl bootout gui/$(id -u)/com.anthony.mac-data-backup`, then remove the plist. The church job is unaffected. Encrypted files already on Drive stay there; removing them needs Anthony's approval.

**Finish:** commit and push church-data-backup and watchman. In claude-config, commit `scripts/fleet-manifest.json` only; leave the unrelated `settings.json` change alone.

### Section 8: Docs and links
Setup: frontier · high (fallback: balanced · high) · Lane: Claude · Review: controller
  Claude: Opus 5.5 · high  (fallback: Opus 5.5 · medium)
  Codex:  gpt-6-astra · high  (fallback: gpt-6-sol · high)
  Antigravity: gemini-3.1-pro-high · high  (fallback: gemini-3.7-flash-high · high)
Worktree: shared, single writer
Depends on: Section 7
Agents: none
Reviewers: controller=Claude Opus 5.5 · high; independent=none
Hygiene: Gemini 3.8 Flash (Low) sweep before review

**Owns:**
- In the project: `README.md`, `docs/HANDOFF.md`, `docs/USER-MANUAL.md`, `docs/SETUP-GUIDE.md`, `docs/CREATION-GUIDE.md`, `AGENTS.md`
- `/Users/anthony/Projects/README.md` (this project's line)
- `/Users/anthony/Projects/docs/AUTOMATIONS.md` (new row)
- `/Users/anthony/Projects/docs/STORAGE-POLICY.md` (one line naming both backup folders)
- `/Users/anthony/.claude/skills/anthony-mac-environment/SKILL.md` (add `mac-data-backup` to the live LaunchAgents)

**Do:**
1. **README quick links.**
   - Add a "Your Mac's own data" row, links to both Drive folders, and the mac commands.
   - Fix the stale Drive link to `My Drive/Automation/Backups/church-data`.
   - Add a status line with the first verified Mac run.
2. **USER-MANUAL.**
   - A new plain-language section: what is covered, where, when, what is left out and why, how to check it, how a restore works.
   - Correct the claim that "both hold 14 nightly and 8 weekly". Drive keeps every church copy; the Mac keeps 14 + 8.
3. **SETUP-GUIDE:** step 1 now protects both jobs.
4. **HANDOFF:** current state, commands, health rules, env vars, rollback.
5. **AGENTS.md rules:**
   - work sets go only to Work/OptimuMedicine;
   - never print work-set paths;
   - tests import `_isolate.mjs` first;
   - `install-mac.sh` reloads the live Mac job;
   - every set declares a sensitivity and a destination;
   - secrets never join a set.
6. **Projects index.** Commit only this plan's hunks: `git apply --cached` with a hunk-only patch, then check that `git diff --cached` shows nothing else, because 19 unrelated paths are dirty there.

**Acceptance:** the hygiene sweep finds no dead links, and every quick link opens.

**Verify:** `npm test`, plus a link check of each changed doc.

**Finish:** commit and push church-data-backup, projects-index (hunks only) and claude-skills.

### Section 9: Answer-dependent sets
Setup: frontier · high (fallback: balanced · high) · Lane: Claude · Review: controller + independent
  Claude: Opus 5.5 · high  (fallback: Opus 5.5 · medium)
  Codex:  gpt-6-astra · high  (fallback: gpt-6-sol · high)
  Antigravity: gemini-3.1-pro-high · high  (fallback: gemini-3.7-flash-high · high)
Worktree: shared, single writer
Depends on: Section 8, two green nights, and Anthony's answers
Agents: none
Reviewers: controller=Claude Opus 5.5 · high; independent=gpt-6-sol · high · read-only
Hygiene: Gemini 3.8 Flash (Low) sweep before review

**Do, per answer:**
- **Q1** (answered 2026-10-02; see Build log: one Drive folder for all Plaud recordings, which replaces the options below)
  - A: enable plaud-audio and plaud-transcripts-july.
  - B: the same, but leave out recordings filed in Plaud folders flagged `audio_offsite = 0`. Find them with a read-only query (`sqlite3 -readonly`) of folder flags and audio paths only, never transcripts.
- **Q2**
  - A: enable ai-chat-history, partitioned by month.
  - B: Claude Chat Archive only.
  - Either way, the Codex thread databases stay out.
- **Q3** A: enable plaud-prescrub-db (once).
- **Q4**
  - A: enable mlw-renders (renders plus models).
  - B: models only.
- **Q5** A: enable ai-os-notes.
- **Q6** A:
  - Add personal-plaud-db to the Mac job's work destination.
  - After its first verified night, remove personal-plaud from `SQLITE_DBS` in `scripts/backup.mjs`. The church job then reports 5 sources; update the README table and the dry-run expectation.
  - The older encrypted personal-plaud copies in the church folders (about 950 MB local, more on Drive) stay where they are until Anthony approves removing them.

**Acceptance:**
- The dry run shows each enabled set.
- Seeding stays within the nightly budget, and the heartbeat stays ok.
- `npm run mac:verify -- --set <each new set>` passes.
- One rehearsal each for an audio object and a chat partition.
- With Q6: the church dry run shows 5 ok, and the next church heartbeat is ok with the receipt delivered.

### Section 10: Completion gate (after 7 nights)
Setup: frontier · high (fallback: frontier · high) · Lane: Claude · Review: controller + independent
  Claude: Opus 5.5 · high  (fallback: Opus 5.5 · medium)
  Codex:  gpt-6-astra · high  (fallback: gpt-6-sol · high)
  Antigravity: gemini-3.1-pro-high · high  (fallback: gemini-3.7-flash-high · high)
Worktree: shared, single writer
Depends on: Sections 7 to 9
Agents: none
Reviewers: controller=Claude Opus 5.5 · high; independent=gpt-6-sol · high · read-only on the full diff from the recorded baselines
Hygiene: Gemini 3.8 Flash (Low) sweep before review

**Check:**
- Every enabled set has at least one copy that has been both verified and uploaded.
- Seeding is done, and no file is overdue for a re-read.
- Run `npm run mac -- --deep-verify` once.
- `npm run mac:verify -- --all --offsite 5` passes.
- One restore rehearsal per kind from Drive copies passes.
- Watchman and fleet health have been green for 7 nights, and the church job is unchanged.
- The two Drive folders' sizes match the estimate.

**Finish:**
- Run the completion review.
- Update the docs' status lines.
- Push every touched repo.
- Remove any local review baseline.

## Lane 0 findings (critique, 2026-10-02)

An Opus 5.5 · high read-only critic reviewed the draft against the real code and files. Every finding below is accepted. The section named in "Resolve in" owns the fix and records it in the Build log; where a finding contradicts the section text above, the finding wins.

1. **[blocker] Resolve in Section 1 and 5.** The upload signal behind D6, D7 and Section 5 is wrong. The plan says every uploaded church file carries the Drive item-id xattr. Measured on 2026-10-02: 36 of the 405 files in My Drive/Automation/Backups/church-data have no com.google.drivefs.item-id#S. That includes 12 files from 08-11 and 08-15 that are dataless (evicted, so their only copy is in the cloud). macOS File Provider reports all 405 as NSURLUbiquitousItemIsUploadedKey=true and uploading=false, including all 36 without an item id. As written, about 9% of files would never qualify for local deletion or Drive pruning, the 'no item id 48 hours after copy' rule would turn the heartbeat red within two nights, and pruning could loop: an old Drive copy gets pruned while its local copy, kept for lack of an item id, is re-uploaded by syncOffsite as 'missing'.
   - Fix: In Section 1, replace driveItemId with a driveUploadState helper. It reads NSURLUbiquitousItemIsUploadedKey, IsUploadingKey and DownloadingStatusKey (a JXA one-liner through osascript, ObjC.import('Foundation'), getResourceValueForKeyError, which worked from this shell). Treat the item-id xattr as optional extra evidence, never a requirement. Before trusting the helper, prove it on a fresh probe file in a scratch Drive folder: it must report uploaded=false while the upload is in flight, then true. Change the Section 5 red rule to 'not uploaded per File Provider 48 hours after copy'. Correct the D6 sentence about church files.
2. **[blocker] Resolve in Section 7 (hard gate before go-live).** The passphrase escrow is treated as optional ('If not done yet'), but the whole point of this job is surviving loss of the Mac. The Keychain item church-backup-passphrase is only in /Users/anthony/Library/Keychains/login.keychain-db (created 2026-07-28, never modified). That is a local, non-synced keychain. SETUP-GUIDE.md still says 'One safety step remains: copy the encryption passphrase into your password manager'. Until that is done, every .enc file on Drive (church and Mac) is unreadable if the Mac dies. The mirror object names also depend on an HMAC derived from this passphrase.
   - Fix: Make 'Anthony confirms the passphrase is saved in Apple Passwords or 1Password' a hard gate before Section 7 go-live, and put it first in 'What you need to do'. Section 7 should not proceed on an unconfirmed answer.
3. **[major] Resolve in Section 2.** PHI is routed to the personal destination. ai-usage-db (Projects/ai-usage-dashboard/data/usage.db) goes to My Drive/Automation/Backups/mac-data. A metadata-only check shows 1,329 sessions whose project is OptimuMedicine or Revenue Cycle, 61 of them storing first_prompt text, and 1,038 session_files rows with OptimuMedicine or Revenue Cycle file paths. The same data is in usage.db.corrupt-1786047439030 and the orphan usage WAL files in the personal-archives set. This breaks the plan's own D2 rule ('anything that is, or might be, OptimuMedicine work goes only to Work') and STORAGE-POLICY ('Store OptimuMedicine records in Work/OptimuMedicine').
   - Fix: Move ai-usage-db and the usage.db corrupt and orphan WAL files out of personal-archives into work sets with sensitivity mixed. Add a Section 2 catalog test that every SQLite source is classified by a schema or row probe (counts only), not by folder name.
4. **[major] Resolve in Section 9 (decided: Q6 = A, see Build log).** PHI is already outside Work/OptimuMedicine today, and the plan leaves it there as optional Q6. personal-plaud.db has 60 recordings in folders flagged audio_offsite=0 (work, local-only by KEEPING-ORGANIZED) and 56 optimumedicine.exported.* settings keys. It is backed up nightly into My Drive/Automation/Backups/church-data, and roughly 400 older church files there include it. Section 9 Q6 even says the older copies stay where they are. The database also holds a push_subscriptions row with web-push auth secrets.
   - Fix: Present this to Anthony as a policy conflict that needs fixing, not an optional question. Recommend Q6=A by default: move personal-plaud.db to the work destination, then ask him whether to move or trash the older personal-plaud.sqlite.enc files in Automation/Backups/church-data. Note that the database backup necessarily contains the push-subscription secrets.
5. **[major] Resolve in Section 3.** bsdtar silently corrupts files that change while being read, and the plan's stderr rules cannot see it. Tested with synthetic files in the scratchpad (bsdtar 3.5.3, the plan's exact flags): a file truncated mid-read was archived at its original length, zero-padded at the tail, with exit 0 and no stderr. A file that grew was cut to its stat size, also with exit 0 and no stderr. Section 3 acceptance then calls the set 'ok' with only a changedDuringRead count. Live candidates: Automation/heartbeats.jsonl gets a line about every 2 minutes, plus state.json, pending.json and online-mission.jsonl, which apps may rewrite in place.
   - Fix: For every file whose post-archive re-stat differs: (a) archive it again in a second small tar segment or sidecar object until two stats match (up to N tries); (b) if it still fails, keep the set result but mark it degraded, and turn the heartbeat red after 3 consecutive nights for the same file. Never count a shrunk file as backed up. Also document that a vanished file makes bsdtar exit 1 ('Cannot stat' plus 'Error exit delayed from previous errors'), so exit code 1 alone must not fail the set.
6. **[major] Resolve in Section 1 and 5.** A same-day re-run silently leaves a stale Drive copy that the ledger calls verified. Snapshot names are daily-<UTC date>-<set>..., and encryptStreamTo renames over an existing local file. syncOffsiteOnce (lib.mjs lines 452-473) never compares the source's mtime or hash with the ledger row: same size, ledger size equal and target mtime unchanged means the file is treated as valid and never re-copied. Uncompressed tar sets (exhibition-panels, exhibition-panel-2, mlw-renders, plaud-transcripts-july) pad to 10240-byte blocks, so an edit usually keeps the same size. Fixed-width manifest JSON keeps the same size almost always. Result: Drive keeps run-1 bytes (or a mismatched data and manifest pair) while local cleanup later deletes the run-2 local copy. Section 7 runs several manual runs on one day, which makes this likely. The church job has the same latent bug.
   - Fix: Never reuse a snapshot name: include a UTC time or run id (daily-2026-10-02T1130Z-<set>...), or refuse to overwrite an existing local or Drive name. Also, in the sync used by the Mac job, re-copy when the source mtime or sha256 differs from the ledger row. Add a Section 5 test: two runs on the same day with an equal-size changed tar.
7. **[major] Resolve in Section 5.** Lock and hang chain. The Mac job holds the church lock (/Users/anthony/Backups/church-data/.backup.lock) for its entire run, including long snapshot phases. Run-order steps 7-8 (local cleanup with upload checks, Drive pruning, mirror removals) touch the Drive mount from the parent process, not the killable child. The church job takes the same lock with lockf -s -k and no -t, so it waits forever. Noticed #1 (the church withTimeout cannot fire during the synchronous first sync) means a Drive stall in either job now blocks both indefinitely, with only Watchman's 30-hour staleness check to notice. Noticed #2 (church passphrase() can generate a new passphrase and run add-generic-password -U on any failed read) directly threatens the Mac job's shared key and mirror names.
   - Fix: Take the shared lock only around Drive-touching work, with an overall deadline. Move every Drive-touching step (upload checks, local-cleanup decisions, pruning, mirror removal, re-reads) into the killable child. Bring Noticed #1 (church sync in a child process) and Noticed #2 (never-generate guard in church passphrase()) into Section 1 scope, since the Mac job now depends on both. Add -t to the church lockf call so it fails red instead of hanging.
8. **[major] Resolve in Section 3.** The SQLite snapshot can livelock or hang without a timeout. usage.db (75,676 pages) is in WAL mode, and its WAL was written 5 seconds before the check (the ai-usage-collector agent is always running). The sqlite3 shell's .backup steps 100 pages at a time and restarts whenever another process commits, which is worse under the planned LowPriorityIO. sqlite.mjs run() uses execFileSync with no timeout, so the 30-minute per-set timeout cannot interrupt it, and the Browser Shield lockf -t 600 wait is also synchronous. A hang here holds the church lock (see the lock finding). The Section 3 WAL acceptance test has no concurrent writer.
   - Fix: In snapshotSqliteFile, use VACUUM INTO (one read transaction, no restarts) or a single-step backup, and pass timeout to execFileSync, or spawn it asynchronously and kill it on abort. Add an acceptance test with a writer committing every 100 ms while the snapshot runs.
9. **[major] Resolve in Section 5 and 7.** The disk and Drive-cache math is wrong. The plan says the Mac keeps about 0.3 GB and that 'the Drive app's local cache drains between runs'. Measured: Library/CloudStorage/GoogleDrive-lovelace.aml@gmail.com already holds 22 GB of materialized content. In church-data, 177 of 405 files (every file since 08-28, about 1.5 GB) are still materialized, so files stay local for weeks. The base 2.6 GB and the full ~21 GB of new uploads will mostly sit on this Mac too. Free space is 55 GiB today; Watchman warns at 20 GB, and the job's own 25 GB guard (likely measured without purgeable space) could skip weekly and mirror work 3 nights running and turn red.
   - Fix: After an object is verified and confirmed uploaded, evict it (NSFileManager evictUbiquitousItemAtURL via JXA; test it on the Drive domain first). Measure free space with NSURLVolumeAvailableCapacityForImportantUsageKey, which counts purgeable space, rather than statfs. Correct the plan's 'Mac keeps' estimate.
10. **[major] Resolve in Section 1 and 5.** Static and 'once' sets have unclear retention and can lose data or raise false alarms. For a static set, retention is 'keep 8', but the fingerprint skip means only one copy is ever written, so a single Drive object is the only backup. If a source is later edited or partly deleted, new snapshots are written and after 8 changes the original full copy is pruned, so source deletion propagates. If Anthony removes an archived folder (for example the old project after D12, or Plaud Transcripts), the plan does not say whether the set fails red every night, writes an empty snapshot, or freezes. Tar sets also have no guard against a sudden shrink (ransomware, an app bug wiping state).
   - Fix: Add an explicit rule: a static or once set is frozen after its first verified upload, and that seed snapshot is never pruned. A missing source for a frozen set is reported once, not as nightly red. For all tar sets, alarm and pause pruning when file count or bytes drop more than 30% from the previous snapshot. Write these into Sections 2 and 5 acceptance.
11. **[major] Resolve in Section 3 and 6.** There is a gap in disaster restore for git and mirror sets. Section 6 restores a git snapshot by running 'git clone --no-local of the live repo', but after Mac loss there is no live repo. Bundles from '--branches --not --remotes' also need prerequisite commits that exist only on GitHub, which can disappear after force-pushes or branch deletion. Mirror objects hold raw bytes only; their paths exist only in the index files, and D5 sets no retention for daily-<date>-<set>.index.json.enc.
   - Fix: Section 6: restore git from the GitHub remote URL recorded in the snapshot (store remote URLs in the JSON), and at backup time check that the bundle's prerequisites exist on the remote-tracking refs. Rehearse once in a scratch folder with no access to the live repo. Mirrors: keep every index generation that still references a live object (or never prune indexes), and embed the relative path inside each encrypted object as a small header.
12. **[minor] Resolve in Section 2.** codex-app-db (/Users/anthony/.codex/sqlite/codex-dev.db) goes to the personal destination but holds 44 local_thread_catalog rows whose cwd is OptimuMedicine or Revenue Cycle, with display titles of work threads. It is mixed data under D2's own definition.
   - Fix: Route codex-app-db to the work destination (sensitivity mixed).
13. **[minor] Resolve in Section 2.** app-state (personal) includes Automation/file-organizer. journal.csv and the 2026-09-27 proposal files list moved Downloads file names, with 4+13+13 lines matching work terms (OptimuMedicine, HMSA, EOB, remit). Work file names can contain patient names.
   - Fix: Move Automation/file-organizer into work-misc, or treat app-state as mixed and route it to work.
14. **[minor] Resolve in Section 3.** Live SQLite databases sit inside tar sets and would be copied raw. Projects/preaching/data/preaching.db (its -shm changed today at 06:26) is in small-files; Projects/the-room/data/room.db is in work-misc. A raw tar of a WAL database can capture a torn state, which is exactly why sqlite.mjs exists.
   - Fix: In the Section 2 walker, detect the 'SQLite format 3' header (plus -wal/-shm siblings) inside tar sets and route those files through snapshotSqliteFile automatically, except for files deliberately frozen as raw evidence (the usage.db.corrupt copy).
15. **[minor] Resolve in Section 6.** Drive-only re-reads are mostly not cloud reads. D7 says reading evicted files downloads them from the cloud, but church files stay materialized for about 5 weeks, so a 30-day re-read of a snapshot usually reads the local File Provider cache. Separately, the re-read slice caps bytes at 2 GiB a night, so a single larger file (plaud-transcripts-july is 2.3 GiB raw, uncompressed) is never eligible, and after 120 days the heartbeat goes red.
   - Fix: Evict before a Drive-only re-read so the read really comes from the cloud. Let the first item of a night exceed the byte cap, as the mirror budget already does.
16. **[minor] Resolve in Section 3.** The git capture misses detached-HEAD commits. '--branches --not --remotes' covers only refs/heads. Projects/.claude/worktrees/quizzical-kapitsa-ec2ac1 (Projects index repo) has 1 unpushed commit on a detached HEAD, and OM-RCM has 1 detached worktree. git bundle refuses bare SHAs without refs, and creating refs would write to the repo.
   - Fix: For a detached worktree with unpushed commits, write 'git format-patch --stdout <remote-base>..HEAD' (read-only) into that worktree's JSON entry, and test it.
17. **[minor] Resolve in Section 5.** Implementation limits a fresh executor will hit. The 512 MB git JSON cap is at or above V8's maximum string length (about 2^29 characters), so JSON.stringify or toString fails before the cap triggers, and decryptFrom has maxBuffer 512 MB. execFileSync's default maxBuffer is 1 MB, so 'git bundle create -' through execFileSync fails live (OM-RCM has 93 unpushed commits) while tiny test fixtures pass.
   - Fix: Cap the git document at 256 MB, or write each bundle as its own member in a tar stream. In the Section 3 brief, state the explicit maxBuffer, or stream via spawn. Add a fixture of at least 2 MB.
18. **[minor] Resolve in Section 3.** An acceptance test contradicts the plan's own example. Section 5 requires 'The heartbeat detail contains no "/"', but the example detail is '17/17 sets ok ...'.
   - Fix: Use 'of' in the counts ('17 of 17 sets ok'), or change the test to forbid path-like strings (for example a slash followed by a letter, or any HOME prefix).
19. **[minor] Resolve in Section 6.** Watchman can raise a false alarm on long nights. It runs at 03:00 and 08:00 and alerts when the latest heartbeat for a job is ok:false. D8 allows up to 30 minutes per set and 60 minutes per destination, so a seeding or slow night that started at 04:30 can still show 'offsite phase started' (ok:false) at 08:00.
   - Fix: Add an overall run deadline that ends before 07:45, or write the pre-offsite line with a distinct marker Watchman treats as in-progress until a set age. Test it with a synthetic slow run.
20. **[minor] Resolve in Section 2.** The Section 2 PHI check is too weak to catch the actual leaks. 'mac:dry --paths | grep optimumedicine|revenue cycle' checks file paths only. It would not catch the AI usage DB rows, Codex thread titles, Plaud transcripts or file-organizer proposals found in this review.
   - Fix: Add a per-set probe that runs a counts-only scan for work markers (OptimuMedicine, Revenue Cycle, HMSA, MP Cloud, claim, EOB) over SQLite rows and text files of personal sets. Fail the catalog test on any hit unless the set is explicitly allowlisted.
21. **[minor] Resolve in Section 1.** Plan facts have drifted since drafting. OM-RCM unpushed commits are now 93 (plan: 49), and claude-config HEAD is 0cbc625 (plan baseline: 3abb6c0). The 'about 4,457 GiB free' Drive figure was not re-verified. Free disk is 55 GiB (plan: 58 GB).
   - Fix: Section 1 already re-records baselines. Also restate OM-RCM as 'grows daily' and read the numbers at runtime, not from the plan.
22. **[minor] Resolve in Section 2.** Reviewer disclosure and a sweep hazard. A read-only 'git ls-files --ignored' size sweep across /Users/anthony/Projects printed four top-level ignored folder names inside the old /Users/anthony/Projects/OptimuMedicine (no file contents or file names). Any executor running similar inventory sweeps (Section 2 dry run, gitDirty, size checks) will do the same, against Anthony's 'do not view the old project'.
   - Fix: In Section 2 and every sweep instruction, exclude Projects/OptimuMedicine explicitly from listings and print only aggregate counts and bytes for om-history.

**Data sets the critic found missing or misrouted** (Section 2 adds or reroutes each):

- /Users/anthony/.codex/worktrees/69d3/NEW OPTIMUMEDICINE: Codex worktree of the work repo on a detached HEAD, 135 uncommitted changes, 55 MB. One changed file differs in size from the main checkout, so it holds a version that exists nowhere else. It is excluded only by the blanket '.codex worktrees' rule. Work destination.
- Detached-HEAD unpushed commits: Projects/.claude/worktrees/quizzical-kapitsa-ec2ac1 (1 commit, Projects index repo) and the detached OM-RCM worktree. '--branches' does not capture them.
- /Users/anthony/Projects/3d-studio/models/raw (84 MB) and /Users/anthony/Projects/3d-studio/renders (6.8 MB): not in either the included or excluded list. Sizes match mothers-love-world/studio exactly (apparent duplicate), so Q4 should say which copy is backed up.
- /Users/anthony/Projects/OptimuMedicine/Notes (8 files, 1.2 MB): excluded as a 'full copy in OneDrive2', which cannot be verified without listing the old project. OneDrive2 Documents/Notes has 13 files and 1.33 MB. It costs nothing to include it in om-history by machine.
- /Users/anthony/Music/Music/Media.localized (1,541 audio files, 5.3 GB): excluded as 'system or app managed', but iCloud Music Library status and re-download source (wmc-pull / waple-to-music) are unverified.
- /Users/anthony/Library/Application Support/Signal (112 MB database, 2.8 GB attachments): the exclusion reason 'server-side' is inaccurate (Signal Desktop history is device-local, and song-ingest reads it). STORAGE-POLICY keeps it local, so this needs an explicit decision from Anthony rather than a silent exclusion.
- Mis-routed rather than missing: ai-usage-db, usage.db.corrupt plus the orphan usage WAL files, codex-app-db, and Automation/file-organizer should move from the personal to the work destination. personal-plaud.db (currently in the church folder) should move to work.

**Controller note (2026-10-02).** After the git cleanup on 2026-10-01, many stale branches live on GitHub only as `archive/*` tags while their local branch labels remain. `--branches --not --remotes` would treat those commits as unpushed (it does not exclude tags), which inflates the "unpushed" counts in Noticed item 6 (worship-duty-app, AI OS). Section 3 must exclude commits reachable from tags that exist on the remote (`git ls-remote --tags origin`), and recount before sizing the git set.

## Build log

- 2026-10-02: plan drafted read-only. Provisional review baselines, each to be confirmed or re-recorded by Section 1 before its first edit:
  - church-data-backup 19e675b (clean);
  - watchman 9fdbaf2 (clean);
  - claude-config `/Users/anthony/.claude` 3abb6c0 (1 unrelated dirty file, settings.json; leave it);
  - claude-skills 3c41162 (clean);
  - projects-index `/Users/anthony/Projects` 44c5b63 (19 unrelated dirty paths; commit only this plan's hunks).

- 2026-10-02: Lane 0 critique ran (Opus 5.5 · high, read-only): 2 blockers, 9 major, 11 minor, 7 missing or misrouted data sets. All accepted and mapped to sections in "Lane 0 findings" above.
- 2026-10-02: controller decisions: Q3 = B (pre-scrub database not backed up; its content was removed on purpose), Q5 = B (AI OS notes stay on this Mac as they say), Q6 = A (personal-plaud.db nightly copy moves to the Work destination; older church-folder copies stay until Anthony decides).
- 2026-10-02: Anthony's answers (planning chat): **mode = Full project**.
  - **Q1, in his words: "Just put it all in one folder in drive for all plaud recordings."** Section 9 implements this instead of the plaud-audio mirror and the work-only routing: every Plaud recording, including the ones filed in work folders flagged `audio_offsite = 0`, plus the July `~/Plaud Transcripts` folder (as a subfolder), lands in the ONE existing Drive folder `My Drive/Automation/Backups/personal-plaud-audio`, in the same playable format Personal Plaud already uses there (6 plain .mp3 files today). Prefer extending Personal Plaud's own audio-offsite feature (`/Users/anthony/Projects/personal-plaud/app/config.py`, its SETUP-GUIDE) over a second mechanism; Personal Plaud is a live app, so follow its AGENTS.md, run its tests, and do not change its transcription or deletion behavior. This is Anthony's explicit choice and overrides the earlier local-only flag and the Work/OptimuMedicine routing for recordings only.
  - **Q2, in his words: "Only in Google Drive."** Read as: yes, back up all three chat histories (Claude Chat Archive, Codex sessions, Antigravity), to Google Drive only (no other service), in the Work/OptimuMedicine destination as planned because they mix work data. If the Section 9 chat finds this reading doubtful (for example he meant moving chats off the Mac), ask Anthony one question before building it.
  - **Q4: both** (renders and 3D models; mlw-renders enabled).
- 2026-10-02: Full project run started (Claude Opus 5.5 · high, one chat). Work happens in the worktree `/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup` on branch `worktree-mac-data-backup`, so nothing reaches the live 3:30 AM job until go-live. Baselines re-recorded (Lane 0 finding 21): church-data-backup 90801c3 (clean); watchman 9fdbaf2 (clean); claude-config 0cbc625 (1 unrelated dirty file); claude-skills 803b824 (1 unrelated dirty file); projects-index f4c904c (19 unrelated dirty paths). OM-RCM unpushed commits and Drive free space are read at run time, never from this plan.
- 2026-10-02: **Section 1 done** (review pending at commit). Shipped the streaming, retention, pruning, re-read and lock plumbing in `scripts/lib.mjs`, a new `scripts/drive-state.mjs` (File Provider upload state, evict, purgeable-aware free space), and the three church fixes from Lane 0 finding 7 (`scripts/offsite-child.mjs` killable sync; bounded lock wait with a red "backup lock busy" heartbeat; `passphrase()` never generates once backups exist). Finding 1 proven live on a random probe file (uploaded false while in flight, true after 21 s; evict then re-read is a genuine cloud read). Finding 6: `syncOffsiteOnce({ sourceCheck })`. Findings 10 and 15: `selectRetention({ pinned })`, first re-read may exceed the byte cap. Deviation: Drive helpers live in `drive-state.mjs`, not lib.mjs. Tests 57 to 91 (1 opt-in). Setup line accurate. Details: docs/runs/2026-10-02-mac-data-backup/lanes/S1.md.
- 2026-10-02: Section 1 independent review (gpt-6-sol, two rounds): 2 blockers and 3 majors, then 4 follow-ups, all fixed (prune proves each newer copy and re-hashes the newest from Drive; mixed groups refused; source stamp with ctime and inode; re-reads only after confirmed eviction; passphrase generation needs an explicit first-run flag and fails closed). Accepted risk: a caller passing a wrong groupKey; Section 5 derives it from the one name parser and tests it. Commits 290b5d1, c2c92e1.
- 2026-10-02, about 11:15 local: **Anthony's decision: no encryption anywhere.** Asked whether the passphrase was saved off the Mac, he answered "Why is there a passphrase", then "There's no reason to have a pass phrase. Why are you making everything so complicated", and, offered "keep them locked" or "plain copies, no key", chose: "I don't need anything to be locked. Not even the church back up." This replaces plan D4's encrypted names, D10 (passphrase), the Lane 0 finding 2 gate, and the project rule "Only .enc files may leave the Mac". From here: the church job writes plain `.json` and `.sqlite` copies (the ~400 older `.enc` files stay as they are; the Keychain key still opens them); the Mac job writes plain gzip files, and mirror sets copy media as ordinary files in ordinary folders. Unchanged: work data goes only to Work/OptimuMedicine (STORAGE-POLICY, not encryption, requires that), secrets never join a set, verification by genuine reads, the deletion rules. The LV Zion receipt's wire format is unchanged (its `encrypted` field now describes the plain file's size and SHA-256). Also answered: go live when checks pass; Signal and Apple Music stay out for now.
- 2026-10-02: **Section 2 done** (review pending at commit). Catalog, walker, guards and `npm run mac:dry`. Routing moved toward work only: ai-usage-db, usage-archives, codex-app-db, file-organizer, fleet status files, LaunchAgents, LinkRouter, PlaudTranscribe, personal-flow bench, .codex config, the Projects index (dirty files and repo) and ai-usage-dashboard code. om-rcm-git renamed om-git and also covers the work repo with its Codex worktree. Work-marker regex drops the bare words "claim" and "EOB" (hundreds of false hits). 4 unreadable cloud-placeholder folders in NEW OPTIMUMEDICINE are counted, not failed. Live dry run clean, no work paths printed. Tests 120 (1 opt-in). Details: lanes/S2.md.
- 2026-10-02: Section 2 independent review (gpt-6-sol, two rounds) fixed: symlinked parents refused (globs included), WAL in fingerprints, git sets inspected for keys and work markers by full content (one reviewed exception: the worship duty app's public Firebase key in firebase-config.js and sw.js), old project excluded from git by pathspec, SQLite probed on a consistent copy, verified placeholder signature, missing sources fail unless frozen. Two more repos (AI Project OS, Personal Flow) moved to om-git after the deeper scan.
- 2026-10-02: **Section 3 done**, reviewed twice. Deviation: the tar stream is written in Node (bsdtar silently tears changing files, Lane 0 finding 5); files changed mid-read are re-read and appended, torn files fail. Git redesigned on review: monthly full-history anchor plus nightly bundles on its tips, so restores need neither GitHub nor the live repo. Details: lanes/S3.md.
- 2026-10-02: **Section 4 done**, reviewed; then redesigned with the no-encryption decision: media copied to Drive as ordinary files, each read back before it replaces a proven copy. Details: lanes/S4.md.
- 2026-10-02: **Section 5 done**, reviewed twice (deletion logic). Damaged or lost state, a backwards clock, unproven manifests and test hooks all fenced. Details: lanes/S5.md.
- 2026-10-02: **Section 6 done** (mac:verify, mac:restore rehearsal-only; git rebuilt from anchor in an empty repository). Details: lanes/S6.md.
- 2026-10-02: **Section 7 go-live.** Passphrase gate (Lane 0 finding 2) superseded by Anthony's no-encryption decision. Branch fast-forwarded into main (Anthony approved go-live with the merge). launchd probe: every set readable, Pictures/Movies/Music included; it surfaced the launchd form of the placeholder error ("Unknown system error -11"), fixed. Installed `com.anthony.mac-data-backup` (04:30). Watchman (`mac-data-backup`: 30 h) and fleet manifest registered; Watchman tests 81 OK, dry run raises nothing new; fleet check shows the new label "missing-evidence" until its first heartbeat. First real run under launchd at 11:55: 23 of 23 sets green; Drive personal 22 snapshots + 534 media files (1.61 GB), work 20 snapshots (0.69 GB); `mac:verify -- --offsite 3` 48 verified 0 failed; one rehearsal per kind matched its manifest exactly (docs/RESTORE-REHEARSAL.md). Also found: test runs had left about 10 GB of synthetic data in TMPDIR; removed, and tests now clean up. Open: step 9 (next morning checks). Details: lanes/S7.md.
- 2026-10-02: **Section 8 docs done**: README, USER-MANUAL, SETUP-GUIDE, HANDOFF, CREATION-GUIDE, AGENTS.md rules; Projects README line, AUTOMATIONS row and STORAGE-POLICY line committed as hunks only (19 unrelated dirty paths left untouched); anthony-mac-environment skill line. Hygiene by the controller (Gemini not used): every new link resolves; 3 older broken links to retired projects left as unrelated. Details: lanes/S8.md.
- 2026-10-02: **Resume dates.** Section 7 step 9: on 2026-10-03 after 08:00 (church run 03:30 with the new plain output and receipt, Mac run 04:30). Section 9 (answer-gated sets Q2, Q4, Q6, and Q1 in Personal Plaud): after two green Mac nights, from 2026-10-04 after 08:00. Section 10 completion gate: after seven green nights, from 2026-10-09 after 08:00.

## Noticed, not part of this plan

1. **The church job's hard offsite timeout cannot fire during the first sync attempt.** `withTimeout(syncOffsite(...))` evaluates `syncOffsite`, which runs the synchronous `syncOffsiteOnce` before the timer exists. A hung Drive read would hang the job, which is the 2026-09-22 failure mode. Found by reading the code, not reproduced. Recommend a small separate fix that runs the sync in a child process, as this plan does for the new job.
2. **The church job's `passphrase()` would create and save a new passphrase if a Keychain read ever came back empty.** That would make older backups unreadable unless the passphrase is in a password manager. Recommend the same never-generate guard used here.
3. **The church Drive folder grows without limit.** It is never pruned (about 1.9 GB a month), and Sunday writes byte-identical weekly duplicates (H14). The retention selector built here could be reused later.
4. **The church docs are out of date.** The README and USER-MANUAL point at `My Drive/Backups/church-data` and claim Drive keeps 14 + 8. Fixed in Section 8, since those docs are edited anyway.
5. **Work files sit in iCloud, which is not an approved PHI home:**
   - `~/Documents/OptimuMedicine_Expected_Payments_With_Payer_Matrix.xlsx`
   - `~/Documents/Work`
   - `RCM-STATIC-WORKBOOK-v1.xlsx` at the iCloud root
   - Drive `Archive/AI Session Logs/Codex Sessions` probably holds work sessions outside Work/OptimuMedicine (unverified).
6. **Unpushed code.** OM-RCM rose from 27 to 49 unpushed commits during planning; worship-duty-app has 97, household-budget-dashboard 27, AI OS 26. Pushing to the private repos is the real fix; this backup is the safety net.
7. **The church job missed 2026-10-01.** The Mac rebooted at 04:07, and launchd does not catch up a calendar job missed while the Mac was off.
8. **Not covered, by design:**
   - `~/Downloads` (2.1 GB): not iCloud, not readable by background jobs, and not storage under KEEPING-ORGANIZED.
   - The Homebrew postgres database `lv_zion_9a_QBXcdW` (20 MB): owner unknown, left out, unverified.
9. **Old shared Supabase backups.** The old `supabase-shared` encrypted backups are no longer in the church folders, possibly in Drive trash. If that was not intended, they were the last copy of pre-migration Family Budget, Bible Study Tracker and Quiz data.
