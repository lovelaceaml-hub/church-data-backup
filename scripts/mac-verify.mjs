#!/usr/bin/env node
/**
 * Prove the Mac data backups open: decrypt and check them.
 *
 *   node scripts/mac-verify.mjs                  # the newest snapshot of every set and month
 *   node scripts/mac-verify.mjs --all            # every snapshot found
 *   node scripts/mac-verify.mjs --set app-state  # one set
 *   node scripts/mac-verify.mjs --offsite 3      # also check 3 more Drive copies per destination
 *
 * Read-only. Snapshots use checkSnapshot (hash against the manifest, then
 * bsdtar, sqlite3 or git reads the content back). Mirror sets: the newest
 * index plus up to --offsite sample objects (default 2), each hash-checked.
 * Output names sets and counts only, never a source path (plan D4).
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { requirePassphrase } from "./lib.mjs";
import { DESTINATIONS, SETS } from "./mac-sets.mjs";
import { checkSnapshot, manifestNameFor, parseSnapshotName, snapshotGroupKey } from "./mac-snapshot.mjs";
import { readMirrorIndex, restoreMirrorObject } from "./mac-mirror.mjs";

/** Snapshot data files of one destination: local copies first, then Drive. */
function snapshotFiles(dest) {
  const files = new Map();
  for (const dir of [dest.localDir, dest.offsiteDir]) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      const parsed = parseSnapshotName(name);
      if (!parsed || !(parsed.data || parsed.ext === "index.json") || files.has(name)) continue;
      files.set(name, { name, file: path.join(dir, name), dir, parsed, offsite: dir === dest.offsiteDir });
    }
  }
  return [...files.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}

export async function verify({ all = false, setName = null, offsite = 0, pass = requirePassphrase(), log = console.log } = {}) {
  let bad = 0;
  let good = 0;
  for (const dest of Object.values(DESTINATIONS)) {
    const files = snapshotFiles(dest);
    const sets = SETS.filter((set) => set.destination === dest.name && (!setName || set.name === setName));
    for (const set of sets) {
      if (set.kind === "mirror") {
        const indexes = files.filter((item) => item.parsed.set === set.name && item.parsed.ext === "index.json");
        const newest = indexes.at(-1);
        if (!newest) continue;
        let index;
        try {
          index = await readMirrorIndex(newest.file, pass);
        } catch {
          bad += 1;
          log(`  !! ${dest.name.padEnd(8)} ${set.name.padEnd(24)} index unreadable`);
          continue;
        }
        const entries = Object.values(index.entries).filter((entry) => entry.contentSha256);
        const sample = entries.slice(0, Math.max(2, offsite));
        let ok = 0;
        for (const entry of sample) {
          const objectFile = [dest.localDir, dest.offsiteDir].map((dir) => path.join(dir, entry.object)).find((file) => fs.existsSync(file));
          try {
            if (!objectFile) throw new Error("missing");
            await restoreMirrorObject(objectFile, pass, null, { expectedSha256: entry.contentSha256 });
            ok += 1;
          } catch {
            bad += 1;
          }
        }
        good += ok;
        log(`  ${ok === sample.length ? "ok" : "!!"} ${dest.name.padEnd(8)} ${set.name.padEnd(24)} index of ${Object.keys(index.entries).length} files · ${ok} of ${sample.length} sampled objects match`);
        continue;
      }
      const mine = files.filter((item) => item.parsed.set === set.name && item.parsed.data);
      const byGroup = new Map();
      for (const item of mine) {
        const key = snapshotGroupKey(item.name);
        if (!byGroup.has(key)) byGroup.set(key, []);
        byGroup.get(key).push(item);
      }
      const chosen = [];
      for (const group of byGroup.values()) {
        if (all) chosen.push(...group);
        else {
          chosen.push(group.at(-1));
          const extra = group.filter((item) => item.offsite && item !== group.at(-1)).slice(-offsite);
          chosen.push(...extra);
        }
      }
      for (const item of chosen) {
        const manifest = path.join(item.dir, manifestNameFor(item.name));
        const result = await checkSnapshot(item.file, manifest, pass);
        if (result.ok) good += 1;
        else bad += 1;
        log(`  ${result.ok ? "ok" : "!!"} ${dest.name.padEnd(8)} ${set.name.padEnd(24)} ${item.parsed.stamp}${item.parsed.partition ? ` month ${item.parsed.partition}` : ""} ${item.offsite ? "(Drive)" : "(local)"} ${result.ok ? "verified" : result.reason}`);
      }
    }
  }
  log(`\n${good} verified, ${bad} failed.`);
  return bad ? 1 : 0;
}

async function main() {
  const args = process.argv.slice(2);
  const valueOf = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  return verify({ all: args.includes("--all"), setName: valueOf("--set") ?? null, offsite: Number(valueOf("--offsite") ?? 0) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code), (error) => {
    console.error(`!! ${error.code ?? error.name}: ${error.message}`);
    process.exit(1);
  });
}
