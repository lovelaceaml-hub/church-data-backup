# Run: 2026-10-02-mac-data-backup

Plan ID: 2026-10-02-mac-data-backup
Plan file: /Users/anthony/Projects/church-data-backup/docs/PLAN-mac-data-backup.md
Runner: full project (one chat)
Started: 2026-10-02T16:32Z
Coordinator: Claude Opus 5.5 · high

## Baselines

| Repo | Path | Branch | Baseline HEAD |
|---|---|---|---|
| church-data-backup | /Users/anthony/Projects/church-data-backup | main | 90801c3 |
| watchman | /Users/anthony/Projects/watchman | main | 9fdbaf2 |
| claude-config | /Users/anthony/.claude | main | 0cbc625 |
| claude-skills | /Users/anthony/.claude/skills | main | 803b824 |
| projects-index | /Users/anthony/Projects | main | f4c904c |

## Lanes

| Lane | Title | State | Model | Worktree | Review | Depends on |
|---|---|---|---|---|---|---|
| L0 | Adversarial plan critique | done (planning chat) | Opus 5.5 · high | none | none | none |
| S1 | Shared streaming, retention and verification plumbing | done | Opus 5.5 · high | worktree-mac-data-backup | gpt-6-sol, 2 rounds | none |
| S2 | Set catalog, source walker, secret and routing guards, dry run | done | Opus 5.5 · high | worktree-mac-data-backup | gpt-6-sol, 2 rounds | S1 |
| S3 | Snapshot writers (tar, sqlite, git) and manifests | done | Opus 5.5 · high | worktree-mac-data-backup | gpt-6-sol, 2 rounds | S1, S2 |
| S4 | Mirror writer | done (redesigned plain) | Opus 5.5 · high | worktree-mac-data-backup | gpt-6-sol | S1, S2 |
| S5 | Nightly runner, offsite child process, retention and heartbeat | done | Opus 5.5 · high | worktree-mac-data-backup | gpt-6-sol, 2 rounds | S3, S4 |
| S6 | Verify and restore tools | done | Opus 5.5 · high | worktree-mac-data-backup | controller | S5 |
| S7 | Go live | waiting (next-morning checks 2026-10-03) | Opus 5.5 · high | main | controller | S6 |
| S8 | Docs and links | done | Opus 5.5 · high | main | controller | S7 |
| S9 | Answer-dependent sets | waiting (two green nights, from 2026-10-04) | pending | pending | pending | S8 |
| S10 | Completion gate (after 7 nights) | waiting (from 2026-10-09) | pending | pending | pending | S7 to S9 |

## Folders

- lanes/: one file per lane (work order, result, review).
- research/: review briefs and independent review outputs.
