- **Blocker, not fixed:** `pruneOffsite` still does not compare the newer Drive file’s bytes with the ledger digest. It checks digest format, size and modification time, so changed bytes with the same size and restored time can authorize deletion of older copies. [scripts/lib.mjs:1168](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/lib.mjs:1168)

- **Blocker, partly fixed:** Mixed groups are rejected only if the caller supplies a correct `groupKey`. A faulty key that assigns two sets the same value still lets one set authorize deletion of the other. [scripts/lib.mjs:1195](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/lib.mjs:1195)

- **Major, partly fixed:** The passphrase guard now fails closed on unreadable folders and requires an explicit first-run flag. It misses configured Mac offsite path overrides and treats a missing Drive mount as an empty folder. **When the Keychain read succeeds, `passphrase()` still returns that value exactly as before.** [scripts/lib.mjs:271](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/lib.mjs:271)

- **Major, new:** Failed evictions leave rows due, but those rows still consume the nightly read limit. If enough oldest files repeatedly fail eviction, later files never get a cloud re-read. [scripts/lib.mjs:1276](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/lib.mjs:1276)

- **Major, fixed:** `sourceCheck` now detects the reported equal-size rewrite with restored modification time using ctime and inode. [scripts/lib.mjs:625](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/lib.mjs:625)

- **Major, fixed:** `reverifyOffsiteOnly` no longer refreshes `verifiedAt` unless eviction returns `true`. [scripts/lib.mjs:1288](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/lib.mjs:1288)

- **Minor, partly fixed:** Pruning tests now use real fixture digests and cover changed size, invalid digest format and mixed groups. They still do not cover same-size changed bytes with restored time or a wrong, well-formed digest. [test/mac-retention.test.mjs:173](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/test/mac-retention.test.mjs:173)

This was a read-only code review; I did not run tests. **What you need to do:** Nothing.