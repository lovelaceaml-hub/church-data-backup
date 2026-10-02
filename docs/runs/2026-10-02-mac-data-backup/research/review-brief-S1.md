# Independent review brief: Section 1

You are an independent, read-only code reviewer (gpt-6-sol · high). Claude Opus 5.5 wrote this code; you did not. Do not edit anything.

Repository: /Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup
Diff under review: `git diff 90801c3..59624ed` (Section 1 of docs/PLAN-mac-data-backup.md, plus the Lane 0 findings 1, 6, 7, 10, 15 mapped to it; read the plan's Section 1 and "Lane 0 findings").

Context: this project makes nightly encrypted backups. `scripts/backup.mjs` is a LIVE church backup job that must keep working exactly as before except for the three deliberate changes (offsite sync in a killable child process, bounded lock wait with a red heartbeat, passphrase() never generating once backups exist). The new helpers will drive deletion of backups, so a bug that deletes too much, trusts an unverified copy, or writes plaintext to disk is the worst kind.

Look for, in order of importance:
1. Anything that could delete or prune a backup that is not proven safe (pruneOffsite, selectRetention, reverifyOffsiteOnly ledger handling).
2. Regressions in the live church job (backup.mjs, offsite-child.mjs, syncOffsiteOnce, passphrase, heartbeat signature change).
3. Plaintext reaching disk, temp files left behind, openssl processes not killed, promises that never settle (encryptStreamTo, decryptStream, runNodeChild).
4. Lock behaviour (runUnderLock, lockf -t semantics on macOS, exit status 75).
5. Test gaps where an acceptance criterion in Section 1 is not really proven.

Rules: never open anything under /Users/anthony/Backups, Google Drive, or any data folder; review code and tests only. Do not run the backup itself. You may run `npm test` inside the repository if your sandbox allows it.

Output: a severity-ranked list (blocker, major, minor) of concrete findings, each with file:line, the failure scenario, and a suggested fix. If you find nothing material in an area, say what you checked. No approval statement is needed.
