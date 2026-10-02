# Kickoff: Mac Data Backup, full project

```text
Implement the full Mac Data Backup plan at /Users/anthony/Projects/church-data-backup/docs/PLAN-mac-data-backup.md

Read first: /Users/anthony/Projects/church-data-backup/docs/PLAN-mac-data-backup.md (including its Build log) and /Users/anthony/Projects/church-data-backup/docs/runs/2026-10-02-mac-data-backup/INDEX.md
```

## Setup (every section)

Claude: Opus 5.5 · high (fallback: Opus 5.5 · medium) · Lane: Claude · Agents: none · Review: per section's setup line (controller Opus 5.5 · high; independent gpt-6-sol · high · read-only where the section says so) · Hygiene: Gemini 3.8 Flash (Low) sweep before each review, or the controller does it when Gemini is unavailable.

## Execution envelope

- Project / unit: Mac Data Backup, full project (Sections 1 to 10; Lane 0 critique already done, its findings are in the plan).
- Lane: Claude.
- Read first:
  1. /Users/anthony/Projects/church-data-backup/docs/PLAN-mac-data-backup.md (including "Lane 0 findings" and the Build log)
  2. /Users/anthony/Projects/church-data-backup/docs/runs/2026-10-02-mac-data-backup/INDEX.md
  3. /Users/anthony/Projects/church-data-backup/docs/HANDOFF.md (and AGENTS.md)
- In scope: everything the plan's sections own, in /Users/anthony/Projects/church-data-backup; the watchman config and fleet manifest registration named in the plan; the projects index line for this project; and, for Section 9 Q1 only, Personal Plaud's audio-offsite setting (/Users/anthony/Projects/personal-plaud), following that repo's AGENTS.md and tests.
- Protected / out of scope: the live church backup's behavior (it must stay green every night; any shared-code change keeps every existing test passing); live databases (snapshot only, never modify); backup contents and PHI (never open, print or copy plaintext; counts and sizes only; never list /Users/anthony/Projects/OptimuMedicine); secrets and the Keychain values; Drive files this job did not create; other projects' code.
- Acceptance: each section's own Acceptance list, plus the Lane 0 finding mapped to it, plus Section 10's completion gate (7 green nights, verified uploads, restore rehearsals).
- Verify: each section's Verify commands; always `cd /Users/anthony/Projects/church-data-backup && npm test && npm run test:receipt && npm run backup:dry`.
- Completion output: per section, a Build log entry (what shipped, deviations, setup-line accuracy, review result) and the lane file docs/runs/2026-10-02-mac-data-backup/lanes/S<N>.md; commits pushed to lovelaceaml-hub/church-data-backup (no deploy pipeline on this repo).
- Record file: docs/runs/2026-10-02-mac-data-backup/lanes/S<N>.md
- Board: pending
- Critique: Lane 0 done on 2026-10-02 (Opus 5.5 · high, read-only); findings accepted in the plan.

## Safety facts

- Only `.enc` files leave the Mac. No plaintext snapshot on disk beyond the existing short-lived SQLite temp file pattern.
- Work data: Drive `My Drive/Work/OptimuMedicine` only, except Anthony's explicit 2026-10-02 choice that ALL Plaud recordings go to the one folder `My Drive/Automation/Backups/personal-plaud-audio` (see Build log).
- `scripts/install.sh` reloads the live church LaunchAgent; the new job gets its own LaunchAgent at Section 7. Never `launchctl` anything else.
- The Section 7 passphrase gate (Lane 0 finding 2) still applies. On 2026-10-02 Anthony said "just ignore the keys" about an old Google Stitch key and an OpenAI key; that was not about this backup passphrase, so ask him once at Section 7 whether `church-backup-passphrase` is saved off this Mac, and record his answer.
- Sections 9 and 10 wait on real nights. When a section must wait, stop with the closing block and say exactly when to resume; do not sit in a loop.
- Gate: the Build log must show the plan drafted, Lane 0 done, and Anthony's answers recorded (2026-10-02). If not, stop and report.
