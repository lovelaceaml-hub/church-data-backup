## Blocker

- [scripts/lib.mjs:1156](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/lib.mjs:1156): `pruneOffsite` accepts any ledger row for a newer file. It does not check the row’s digest against the file. The pruning test even uses `sha256: "x"` and still deletes older copies. If a newer Drive file changes after verification, an uploaded but unverified replacement can authorize deletion. Check the newer file against its ledger proof before pruning, and add a stale or invalid row test.

- [scripts/lib.mjs:1151](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/lib.mjs:1151): `pruneOffsite` trusts the caller’s grouping without checking that the kept and dropped files belong to the same set. A grouping mistake could delete an `app-state` backup because a newer, verified backup of another set exists. Enforce set identity inside the deletion helper and test a mixed group.

## Major

- [scripts/lib.mjs:628](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/lib.mjs:628): `sourceCheck` detects a same-name rewrite by modification time alone. Equal-size changed bytes with a preserved or repeated timestamp still use the old Drive copy and ledger row. Compare a stored source digest, or prohibit overwriting snapshot names. Test changed bytes with unchanged size *and* timestamp.

- [scripts/lib.mjs:1230](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/lib.mjs:1230): `reverifyOffsiteOnly` refreshes `verifiedAt` even when eviction fails or no eviction function is supplied. That read may come from the local Drive cache, leaving the cloud copy unproven. Require confirmed eviction before recording a cloud re-read; test a failed eviction.

- [scripts/lib.mjs:263](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/lib.mjs:263): the church passphrase guard treats a directory read error as “no backups” and checks only the church folders. If the Keychain read fails while those folders are inaccessible or empty but shared Mac backups exist, it can generate and save a replacement key. Fail closed on unreadable locations and use an explicit first-run bootstrap path.

## Minor

- [test/mac-retention.test.mjs:91](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/test/mac-retention.test.mjs:91): the pruning fixtures use a dummy digest, so the tests do not prove the deletion criterion. Add cases for invalid digest, changed Drive content, and a kept file from another set.

I checked the streaming encryption and decryption paths for plaintext files and cleanup, the child timeout path, the heartbeat change, and macOS `lockf` semantics. I found no further material issue there. I did not run tests because this session’s sandbox is read only; the lane record reports its earlier test run.

**What you need to do:** Nothing.