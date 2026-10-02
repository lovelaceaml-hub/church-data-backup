#!/usr/bin/env node
/**
 * Nightly encrypted backup of the data on this Mac that exists nowhere else.
 * A separate job from scripts/backup.mjs (plan D1), sharing its passphrase,
 * lock file and offsite verification code.
 *
 *   node scripts/mac-backup.mjs --dry-run           # what each set would take; writes nothing
 *   node scripts/mac-backup.mjs --dry-run --paths   # also list files, personal sets only
 *   node scripts/mac-backup.mjs --dry-run --only app-state,small-files
 *
 * The dry run never touches the Keychain, never writes a file, and never
 * prints a path of a work set (counts and sizes only, plan D4).
 */
import fs from "node:fs";
import path from "node:path";
import { DESTINATIONS, MAC_BACKUP_DIR, MAC_HOME, SETS, assertDestinationAllowed, isEnabled } from "./mac-sets.mjs";
import { probeWorkMarkers, walkSet } from "./mac-walk.mjs";
import { inspectGitSet } from "./mac-snapshot.mjs";

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const SHOW_PATHS = args.includes("--paths");
const onlyIndex = args.indexOf("--only");
const ONLY = onlyIndex >= 0 ? new Set(String(args[onlyIndex + 1] ?? "").split(",").filter(Boolean)) : null;

export function formatBytes(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(path.join(MAC_BACKUP_DIR, "state.json"), "utf8"));
  } catch {
    return { sets: {} };
  }
}

async function dryRun() {
  const state = loadState();
  let problems = 0;
  console.log(`Mac data backup — ${new Date().toLocaleString()}  [DRY RUN]`);
  for (const destination of Object.values(DESTINATIONS)) {
    for (const set of SETS.filter((item) => item.destination === destination.name)) {
      if (ONLY && !ONLY.has(set.name)) continue;
      assertDestinationAllowed(set, destination.offsiteDir, destination.offsiteRoot);
      const head = `${destination.name.padEnd(8)} ${set.name.padEnd(24)} ${set.kind.padEnd(6)} ${set.cadence.padEnd(7)}`;
      if (!isEnabled(set)) {
        console.log(`  .. ${head} waiting for answer ${set.enabledBy}`);
        continue;
      }
      if (set.kind === "git") {
        let info;
        try {
          info = await inspectGitSet(set, { home: MAC_HOME });
        } catch (error) {
          problems += 1;
          console.log(`  !! ${head} enabled  could not be inspected (${error.code ?? error.name ?? "Error"})`);
          continue;
        }
        const bad = info.missing > 0 || info.secrets > 0 || info.markers > 0 || info.problems.length > 0;
        if (bad) problems += 1;
        const parts = [`${info.repos} repos`, `unpushed ${formatBytes(info.bundleBytes)}`, `missing ${info.missing}`, `key-shaped text ${info.secrets}`];
        if (set.destination === "personal") parts.push(`work markers ${info.markers}`);
        if (info.problems.length) parts.push(`problems ${info.problems.length}`);
        console.log(`  ${bad ? "!!" : "ok"} ${head} enabled  ${parts.join(" · ")}  due`);
        continue;
      }
      let walk;
      let markers;
      try {
        walk = walkSet(set, { home: MAC_HOME });
        markers = set.destination === "personal" ? await probeWorkMarkers(set, walk, { home: MAC_HOME }) : null;
      } catch (error) {
        problems += 1;
        console.log(`  !! ${head} enabled  could not be walked (${error.code ?? error.name ?? "Error"})`);
        continue;
      }
      const count = walk.files.length + walk.sqliteDbs.length;
      // A missing source fails the set, except in a static set that is already
      // frozen (its seed copy verified on Drive and never pruned; Section 5
      // reports that once, not nightly).
      const frozen = set.static && state.sets?.[set.name]?.frozen === true;
      const missingFails = walk.missing.length > 0 && !frozen;
      const bad = walk.unreadable.length > 0 || count === 0 || missingFails || (markers && markers.total > 0);
      if (bad) problems += 1;
      const prior = state.sets?.[set.name];
      const due = prior?.fingerprint === walk.fingerprint ? `unchanged since ${String(prior.writtenAt ?? "").slice(0, 10)}` : "due";
      const parts = [
        `${count} files`,
        formatBytes(walk.bytes),
        `held back ${walk.heldBack.length}`,
        `excluded ${walk.excludedRegenerable}`,
        `unreadable ${walk.unreadable.length}`,
      ];
      if (walk.sqliteDbs.length) parts.push(`databases snapshotted ${walk.sqliteDbs.length}`);
      if (walk.placeholders) parts.push(`cloud placeholders ${walk.placeholders}`);
      if (walk.missing.length) parts.push(`missing sources ${walk.missing.length}`);
      if (walk.skippedLarge.length) parts.push(`over 50 MB skipped ${walk.skippedLarge.length}`);
      if (walk.partitions) parts.push(`${Object.keys(walk.partitions).length} months`);
      if (markers) parts.push(`work markers ${markers.total}`);
      console.log(`  ${bad ? "!!" : "ok"} ${head} enabled  ${parts.join(" · ")}  ${due}`);
      if (SHOW_PATHS && set.destination === "personal") {
        for (const file of walk.files) console.log(`       ${file.rel}`);
        for (const rel of walk.sqliteDbs) console.log(`       ${rel} (sqlite snapshot)`);
        for (const rel of walk.heldBack) console.log(`       held back: ${rel}`);
        for (const item of walk.unreadable) console.log(`       unreadable (${item.code}): ${item.rel}`);
        for (const rel of walk.missing) console.log(`       missing source: ${rel}`);
      }
    }
  }
  console.log(problems ? `\n${problems} enabled set(s) need attention.` : "\nEvery enabled set is readable.");
  return problems ? 1 : 0;
}

if (!DRY_RUN) {
  console.error("The real Mac data run arrives in Section 5. Use --dry-run.");
  process.exit(2);
}
process.exit(await dryRun());
