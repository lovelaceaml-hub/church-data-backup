## Blocker

1. [scripts/mac-walk.mjs:126](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-walk.mjs:126): Source expansion accepts a symlink in an intermediate path component. A personal source whose parent points into OptimuMedicine can then be walked under its harmless relative name; the old-project exclusion also sees only that name. **Fix:** reject or resolve every source component before traversal, and apply routing and old-project checks to the resolved path.

2. [scripts/mac-walk.mjs:383](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-walk.mjs:383): When a tar set contains a SQLite database, its WAL is removed from `files` and omitted from the fingerprint. New writes held only in the WAL can leave the set “unchanged,” so no new snapshot is due. **Fix:** include WAL metadata in the database’s fingerprint and test a WAL-only change.

3. [scripts/mac-backup.mjs:53](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-backup.mjs:53): Git sets pass the dry run when any listed repository exists. Neither their contents nor history receive the PHI or secret checks, and missing repositories can be reported on an `ok` line. The personal `code-not-on-github` set could therefore pass while carrying work material or credentials. **Fix:** define and test a safe inspection rule for git captures, and fail when a required repository is missing or cannot be classified.

## Major

4. [scripts/mac-walk.mjs:164](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-walk.mjs:164): `gitDirtyFiles("Projects")` runs Git status with all untracked files before the walker excludes the old project. If that directory is unignored, Git may traverse it for the `ai-memory` set, contrary to the old-project rule. **Fix:** exclude it in the Git command itself and test that the command never descends there.

5. [scripts/mac-walk.mjs:344](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-walk.mjs:344): SQLite sources use `statSync`, which follows a source symlink, and bypass the file-name, folder, and content secret guards. The gated Personal Plaud database is also documented in Lane 0 as containing push-subscription auth secrets. **Fix:** reject symlinked SQLite paths, including ancestors, and explicitly decide how secret-bearing database rows are excluded before enabling that set.

6. [scripts/mac-walk.mjs:447](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-walk.mjs:447): The SQLite work probe uses an immutable read that the code acknowledges may be stale, while its SQL searches only four terms. It misses the probe’s own `OM-RCM`, claim-status, and remittance terms. A personal database can pass despite work rows. **Fix:** inspect a consistent current database snapshot, search the same marker set across text and SQLite, and fail closed if a file cannot be probed.

7. [scripts/mac-walk.mjs:190](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-walk.mjs:190): Every `EDEADLK` or `ETIMEDOUT` is classified as a cloud placeholder and does not fail the set. An ordinary read failure with either code can therefore disappear behind a green dry run. **Fix:** identify placeholders from verified File Provider metadata; otherwise report these errors as unreadable.

8. [scripts/mac-sets.mjs:468](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-sets.mjs:468): `realpathLoose` treats every resolution error like a missing path. A permission error or symlink loop can leave the destination checked by its written path rather than its resolved path. **Fix:** climb only on `ENOENT`; refuse all other resolution errors, then check the destination again immediately before writing.

9. [scripts/mac-walk.mjs:210](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-walk.mjs:210): The fingerprint’s “set config” omits destination and sensitivity. Reclassifying an unchanged set from personal to work can look unchanged to state keyed only by set name, potentially skipping its first work copy. **Fix:** include routing fields in the fingerprint or keep state separately per destination.

## Minor

10. [scripts/mac-backup.mjs:71](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-backup.mjs:71): A set with several sources remains `ok` when one source disappears and another still has files. For example, one `om-archives` source could be lost silently. **Fix:** fail on each missing required source, with an explicit exception for a previously verified frozen set.

11. [scripts/mac-walk.mjs:397](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-walk.mjs:397): Month partitions include `files` but omit detected `sqliteDbs`. A database found inside a partitioned tar source has no month assignment. **Fix:** assign database snapshots to partitions and test that path.

12. [scripts/mac-walk.mjs:51](/Users/anthony/Projects/church-data-backup/.claude/worktrees/mac-data-backup/scripts/mac-walk.mjs:51): The `.example` exception applies to every secret name, including `credentials.json.example`, while D9’s exception concerns environment examples. **Fix:** narrow the exception and test secret-name examples separately.

The catalog does route the named Lane 0 databases and file-organizer data to work. Terminal symlinks are recorded without descent, and the dry-run code has no Keychain or file-write call and has no work-set path-printing branch. This was a code-and-test review only; I did not run tests or open data folders.

**What you need to do:** Nothing.