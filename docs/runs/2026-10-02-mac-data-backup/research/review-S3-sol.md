## Blocker

1. [mac-snapshot.mjs:247](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-snapshot.mjs:247): If a file shrinks during its first tar read and disappears before the retry, the first entry remains, potentially with zero padding. The retry treats disappearance as stable, so `writeTarSnapshot` can report `ok` and `checkSnapshot` can pass. Remove or invalidate the earlier entry when a retry vanishes, and mark the set degraded or failed.

2. [mac-snapshot.mjs:217](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-snapshot.mjs:217): A file can be replaced by a symlink between `lstat` and `open`. The writer follows it and can archive bytes outside the approved source list, including secrets. A later retry does not remove those bytes from the tar. Open without following symlinks and compare the opened file’s identity with the checked entry before reading.

## Major

3. [mac-snapshot.mjs:594](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-snapshot.mjs:594): Git bundles include branches, but omit commits reachable only from a local tag or stash. Remote-tag commits are deliberately excluded. If that remote tag later moves or is deleted, the recorded ref SHA cannot restore the omitted commit after Mac loss. Bundle locally held tag and stash objects that are absent from a verified remote, and retain any object needed without relying on a tag staying put.

4. [mac-snapshot.mjs:517](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-snapshot.mjs:517): Bundle prerequisites are checked against local remote-tracking refs, which can be stale after a remote force-push or branch deletion. `prerequisitesOk` can therefore be true when a fresh clone cannot fetch the bundle. Check prerequisites against current remote objects, or include the necessary base commits in the bundle. Add a restore test after a remote ref moves.

5. [mac-snapshot.mjs:716](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-snapshot.mjs:716): The unpushed-commit scan checks blob content but does not apply secret-name or work-marker checks to committed paths. An unpushed `credentials.txt` with an unrecognized secret, or a personal-set file whose name identifies work material, can enter the bundle. Check every changed path as well as its blob, and reject secret names in tracked captures.

6. [sqlite.mjs:162](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/sqlite.mjs:162): Opening a WAL database with `-readonly` can still create a missing shared-memory sidecar when the live directory is writable. That permits a write beside the live database before the fallback runs. Use a mode that guarantees no source-side sidecar creation, or copy the database and WAL into the private temp directory before opening SQLite.

7. [sqlite.mjs:95](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/sqlite.mjs:95): On timeout or abort, the code kills `lockf`, not necessarily the SQLite or `cp` process it launched. It also rejects before waiting for that child to stop, so work can continue after temp cleanup. Kill and await the whole process group; test timeout and abort while the locked command is running. The same issue applies to [sqlite.mjs:123](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/sqlite.mjs:123).

8. [mac-snapshot.mjs:935](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-snapshot.mjs:935): Tar verification has no deadline when called without a signal and does not explicitly kill the tar child on failure. A stalled listing can hold verification indefinitely. Give it a deadline, kill it on abort or pipeline failure, and await its exit.

9. [mac-snapshot.mjs:953](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-snapshot.mjs:953): `checkSnapshot` verifies tar entry count but does not check the embedded SQLite databases against the manifest’s integrity and row counts. It can return `ok` for an internally invalid database whose tar bytes match the manifest hash. Extract each embedded database into the private temp directory and inspect it before returning `ok`.

## Minor

10. [mac-snapshot.mjs:939](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-snapshot.mjs:939): Entry counting splits tar output on newlines. A valid filename containing a newline counts as two entries, so verification rejects a restorable archive. Use a machine-readable listing or parse tar headers directly.

11. [mac-snapshot.mjs:247](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-snapshot.mjs:247): A file removed between `lstat` and `open` throws instead of following the documented vanished-file warning path. Handle `ENOENT` from `open` as a vanished entry and keep the archive structurally valid.

## Section 2 round-2 findings

| Finding | Status now |
|---|---|
| 1. Symlinked source parent | **Unfixed:** [mac-walk.mjs:151](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-walk.mjs:151) still lists through a symlink during glob expansion before the ancestor check. |
| 2. SQLite WAL fingerprint | **Fixed.** |
| 3. Git capture inspection | **Partly fixed:** full small blobs are scanned, but committed path names are not checked, as in finding 5. |
| 4. Old project in Git status | **Fixed.** |
| 5. SQLite symlinks and secrets | **Partly fixed:** the path check remains; Personal Plaud still has no row exclusion before its gate is enabled. |
| 6. SQLite work probe | **Fixed:** unreadable text now increments probe errors. |
| 7. Placeholder errors | **Fixed:** only failed directory listings with the checked flag count as placeholders. |
| 8. Destination resolution | **Unfixed:** the immediate check before writing remains deferred. |
| 9. Routing fingerprint | **Fixed:** Git now includes destination and sensitivity. |
| 10. Missing source | **Fixed:** the static-set exemption now requires recorded frozen state. |
| 11. Partitioned SQLite | **Fixed.** |
| 12. Secret-name examples | **Fixed.** |

I reviewed the specified diff, plan, lane record, and code and tests only. I found no defect in the pax record length calculation, ustar checksum calculation, pax handling for names and sizes over 8 GB, or the plaintext hash before gzip and matching hash after gunzip. The code streams tar and Git plaintext into encryption; its documented SQLite copies are in private temp directories with cleanup paths. I did not run tests because they create files, and this review was requested as read-only.

**What you need to do:** Nothing.