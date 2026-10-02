## Blockers

- [mac-backup.mjs:84](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-backup.mjs:84), [mac-backup.mjs:452](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-backup.mjs:452): If `state.json` is corrupt before a normal run, `loadState` substitutes empty state and the runner saves it. The offsite child then sees a valid file and may prune without the original seed pins, git anchors, shrink holds, or clock history. **Fix:** preserve an unreadable-state flag through the run and prohibit pruning until state is recovered. The new test corrupts state *after* the runner, so it misses this path.

- [mac-mirror.mjs:34](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-mirror.mjs:34): `.foo` and `_foo` map to the same Drive path and ledger key. If both occur in one mirror set, one copy replaces the other; later runs can keep alternating them. **Fix:** use a reversible, collision-free path encoding, and test both names in one set.

## Majors

- [mac-mirror.mjs:170](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-mirror.mjs:170): A changed mirror file is renamed over its proven Drive copy *before* read-back. If the read fails or hashes differently, the earlier copy is already gone and the bad replacement remains at that path. **Fix:** verify the temporary Drive file before replacing the existing copy, and retain the prior version until replacement succeeds.

- [mac-mirror.mjs:57](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-mirror.mjs:57), [mac-offsite.mjs:338](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-offsite.mjs:338): A matching source stamp makes a mirror file “up to date” without checking that its Drive copy exists. The later re-read records missing files, but the caller ignores that list. A deleted Drive copy is neither repaired nor promptly reported. **Fix:** check Drive existence before skipping the copy and count missing re-read results as failures.

- [mac-offsite.mjs:173](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-offsite.mjs:173), [mac-mirror.mjs:69](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-mirror.mjs:69): Each mirror set may take its first file even when the shared budget is exhausted. With two sets, each can copy a file larger than the whole nightly allowance. **Fix:** apply the one oversized-file exception once per night, across both destinations.

- [lib.mjs:1335](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/lib.mjs:1335): Pruning checks a replacement manifest’s ledger row, size, modification time, and upload state, but rehashes only the newest **data** file. A manifest damaged after its earlier read while retaining those metadata values can authorize deletion of the last usable older pair. **Fix:** rehash and validate the newest replacement manifest immediately before deleting an older pair.

## Minor

- [mac-backup.mjs:463](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-backup.mjs:463): The 60-second minimum gives each destination more time even after the 07:30 deadline has passed. **Fix:** stop launching children when no time remains.

## Section 5 and test coverage

The receipt’s version 1 wire keys remain unchanged. The church sync excludes the hidden ledger and lock; rotation counts plain and older `.enc` files together; explicit verify and restore paths still read older `.enc` files. Routing rejects staged snapshots named for a set in the other destination. The receipt, test-hook, and failed-fingerprint fixes are present. Corrupt-state protection is incomplete in a normal run, manifest proof is partial, and the deadline fix has the exception above.

Add tests for corrupt state **before** the full runner, mirror path collisions, failed read-back while replacing an existing copy, missing Drive mirror files, a shared budget across two sets, and a damaged replacement manifest. The church tests cover mixed-format rotation and sync, but do not exercise legacy `.enc` verify and restore end to end. I reviewed code and tests read-only; I did not run tests because they create files.

**What you need to do:** Nothing for this review.