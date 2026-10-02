#!/usr/bin/env node
/**
 * Restore rehearsals for the Mac data job. Everything restores into
 *   <MAC_BACKUP_DIR>/rehearsal/<stamp>/   (mode 0700, with a marker file)
 * and nowhere else. There is no live-overwrite mode: putting files back in
 * their real place is a manual copy from the rehearsal folder that Anthony
 * approves (docs/USER-MANUAL.md).
 *
 *   node scripts/mac-restore.mjs --rehearse <file.enc>
 *       tar     extracted with bsdtar
 *       sqlite  written as <set>.db, then integrity_check and row counts
 *       git     each repo rebuilt in an empty repository from the set's anchor
 *               bundle plus this snapshot (no GitHub, no live repo needed),
 *               every patch checked with `git apply --check`, untracked files
 *               written beside it
 *   node scripts/mac-restore.mjs --rehearse --set <mirror set> --match <text>     (personal)
 *   node scripts/mac-restore.mjs --rehearse --set <mirror set> --object <n>       (work)
 *   node scripts/mac-restore.mjs --list <file.enc>      manifest entries (personal), counts (work)
 *   node scripts/mac-restore.mjs --clean-rehearsal      removes only folders carrying the marker
 *
 * Work sets never print a path: counts only (plan D4).
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";

import { decryptStream, requirePassphrase } from "./lib.mjs";
import { DESTINATIONS, MAC_BACKUP_DIR, MAC_HOME, SETS } from "./mac-sets.mjs";
import { decryptManifest, killGroup, manifestNameFor, parseSnapshotName, runCapture, snapshotName } from "./mac-snapshot.mjs";
import { inspectSqliteFile } from "./sqlite.mjs";
import { parseMirrorName, readMirrorIndex, restoreMirrorObject } from "./mac-mirror.mjs";

export const REHEARSAL_MARKER = ".mac-rehearsal";
export const REHEARSAL_ROOT = path.join(MAC_BACKUP_DIR, "rehearsal");
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" };

function refuse(message) {
  throw Object.assign(new Error(message), { code: "RESTORE_REFUSED" });
}

/** Every folder a set reads from, resolved: a rehearsal may never land inside one. */
function sourceRoots() {
  const roots = new Set();
  for (const set of SETS) {
    const rels = [
      ...(set.sources ?? []).map((source) => (typeof source === "string" ? source.replace(/\/?\*.*$/, "") : source.gitDirty)),
      ...(set.sqlite ? [path.dirname(set.sqlite.db)] : []),
      ...(set.git?.repos ?? []),
    ];
    for (const rel of rels) {
      if (!rel) continue;
      const abs = path.join(MAC_HOME, rel);
      try {
        roots.add(fs.realpathSync(abs));
      } catch {
        roots.add(path.resolve(abs));
      }
    }
  }
  return [...roots];
}

/**
 * Make a fresh rehearsal folder. Refuses any target that is not under the
 * rehearsal root, or that sits inside a source a set backs up (the rehearsal
 * root itself lives in the job's own folder, which no set reads).
 */
export function newRehearsalDir(stamp = new Date().toISOString().replace(/[-:.]/g, "")) {
  fs.mkdirSync(REHEARSAL_ROOT, { recursive: true, mode: 0o700 });
  const dir = path.join(REHEARSAL_ROOT, stamp);
  assertRehearsalTarget(dir);
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, REHEARSAL_MARKER), `Restore rehearsal ${stamp}. Safe to delete with --clean-rehearsal.\n`, { mode: 0o600 });
  return dir;
}

export function assertRehearsalTarget(dir) {
  const root = fs.realpathSync(REHEARSAL_ROOT);
  const resolved = path.resolve(fs.existsSync(dir) ? fs.realpathSync(dir) : path.join(fs.realpathSync(path.dirname(dir)), path.basename(dir)));
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) refuse("a rehearsal can only go into the rehearsal folder");
  for (const source of sourceRoots()) {
    const inside = path.relative(source, resolved);
    if (inside === "" || (!inside.startsWith("..") && !path.isAbsolute(inside))) refuse("a rehearsal may never go inside a backed-up folder");
  }
  return resolved;
}

export function cleanRehearsals() {
  if (!fs.existsSync(REHEARSAL_ROOT)) return 0;
  let removed = 0;
  for (const name of fs.readdirSync(REHEARSAL_ROOT)) {
    const dir = path.join(REHEARSAL_ROOT, name);
    if (fs.existsSync(path.join(dir, REHEARSAL_MARKER))) {
      fs.rmSync(dir, { recursive: true, force: true });
      removed += 1;
    }
  }
  return removed;
}

function setOfFile(file) {
  const parsed = parseSnapshotName(path.basename(file)) ?? parseMirrorName(path.basename(file));
  return parsed ? SETS.find((set) => set.name === parsed.set) : null;
}

async function decryptTo(file, pass, gz, writable) {
  const { stream, done, kill } = decryptStream(file, pass);
  try {
    await pipeline([stream, ...(gz ? [zlib.createGunzip()] : []), writable]);
    await done;
  } catch (error) {
    kill();
    await done.catch(() => {});
    throw error;
  }
}

async function decryptJson(file, pass, gz) {
  const chunks = [];
  const { Writable } = await import("node:stream");
  await decryptTo(file, pass, gz, new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk); callback(); } }));
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

// ------------------------------------------------------------------ tar

async function rehearseTar(file, pass, dir) {
  const parsed = parseSnapshotName(path.basename(file));
  const tar = spawn("/usr/bin/tar", ["-x", "-f", "-", "-C", dir], { detached: true, stdio: ["pipe", "ignore", "pipe"] });
  let stderr = "";
  tar.stderr.setEncoding("utf8");
  tar.stderr.on("data", (chunk) => { stderr += chunk.slice(0, 2000); });
  const exited = new Promise((resolve) => tar.on("close", resolve));
  try {
    await decryptTo(file, pass, parsed.ext.endsWith(".gz"), tar.stdin);
  } catch (error) {
    killGroup(tar);
    await exited;
    throw error;
  }
  const code = await exited;
  if (code !== 0) throw Object.assign(new Error(`tar could not extract: ${stderr.trim().slice(0, 200)}`), { code: "RESTORE_FAILED" });
  let count = 0;
  const walk = (rel) => {
    for (const name of fs.readdirSync(path.join(dir, rel))) {
      if (!rel && name === REHEARSAL_MARKER) continue;
      const child = rel ? `${rel}/${name}` : name;
      const stat = fs.lstatSync(path.join(dir, child));
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        const inner = fs.readdirSync(path.join(dir, child));
        if (!inner.length) count += 1;
        walk(child);
      } else count += 1;
    }
  };
  walk("");
  return { kind: "tar", restored: count };
}

// --------------------------------------------------------------- sqlite

async function rehearseSqlite(file, pass, dir, set) {
  const out = path.join(dir, `${set?.name ?? "database"}.db`);
  await decryptTo(file, pass, true, fs.createWriteStream(out, { mode: 0o600 }));
  const info = await inspectSqliteFile(out);
  return { kind: "sqlite", restored: 1, integrityOk: info.integrityOk, tables: Object.keys(info.tables).length, rows: info.rows };
}

// ------------------------------------------------------------------ git

function findSibling(name, near) {
  const parsed = parseSnapshotName(name);
  const set = SETS.find((item) => item.name === parsed?.set);
  const dest = set ? DESTINATIONS[set.destination] : null;
  for (const dir of [near, dest?.localDir, dest?.offsiteDir].filter(Boolean)) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

async function git(cwd, args, options = {}) {
  const result = await runCapture("git", ["-C", cwd, ...args], { env: GIT_ENV, timeoutMs: 10 * 60 * 1000, maxBytes: 64 * 1024 * 1024, ...options });
  if (result.code !== 0) throw Object.assign(new Error(`git ${args[0]} failed: ${result.stderr.trim().slice(0, 200)}`), { code: "RESTORE_FAILED" });
  return result.stdout.toString("utf8");
}

async function fetchBundle(repo, b64, label, fetchSpecs) {
  const file = path.join(path.dirname(repo), `.${path.basename(repo)}-${label}.bundle`);
  fs.writeFileSync(file, Buffer.from(b64, "base64"), { mode: 0o600 });
  try {
    await git(repo, ["fetch", "-q", file, ...fetchSpecs]);
  } finally {
    fs.rmSync(file, { force: true });
  }
}

async function rehearseGit(file, pass, dir) {
  const doc = await decryptJson(file, pass, true);
  const manifest = await decryptManifest(findSibling(manifestNameFor(path.basename(file)), path.dirname(file)), pass);
  let anchorDoc = null;
  if (!manifest.anchor) {
    if (!manifest.anchorName) refuse("this git snapshot names no anchor");
    const anchorFile = findSibling(manifest.anchorName, path.dirname(file));
    if (!anchorFile) refuse("the anchor snapshot this git snapshot builds on was not found");
    anchorDoc = await decryptJson(anchorFile, pass, true);
  }
  const result = { kind: "git", repos: 0, commits: 0, patchesChecked: 0, patchesFailed: 0, untracked: 0, detached: 0 };
  for (const repo of doc.repos) {
    result.repos += 1;
    const target = path.join(dir, `repo-${result.repos}`);
    fs.mkdirSync(target, { mode: 0o700 });
    await git(target, ["init", "-q"]);
    const specs = ["refs/heads/*:refs/remotes/backup/*", "refs/tags/*:refs/tags/*"];
    const anchorRepo = anchorDoc?.repos.find((item) => item.rel === repo.rel);
    if (anchorRepo?.bundleBase64) await fetchBundle(target, anchorRepo.bundleBase64, "anchor", specs);
    if (repo.bundleBase64) await fetchBundle(target, repo.bundleBase64, "snapshot", specs);
    const heads = (await git(target, ["for-each-ref", "--format=%(refname)", "refs/remotes/backup"])).split("\n").filter(Boolean);
    if (heads.length) result.commits += Number((await git(target, ["rev-list", "--count", "--all"])).trim());
    for (const [index, wt] of repo.worktrees.entries()) {
      const wtDir = path.join(target, `.worktree-${index}`);
      fs.mkdirSync(wtDir, { mode: 0o700 });
      if (wt.detachedBundleBase64) {
        await fetchBundle(target, wt.detachedBundleBase64, `detached-${index}`, [`HEAD:refs/remotes/backup/detached-${index}`]);
        result.detached += 1;
      }
      if (wt.patch && wt.head) {
        const patchFile = path.join(wtDir, "uncommitted.patch");
        fs.writeFileSync(patchFile, wt.patch, { mode: 0o600 });
        const scratch = path.join(wtDir, "checkout");
        const ok = await runCapture("git", ["-C", target, "worktree", "add", "-q", "--detach", scratch, wt.head], { env: GIT_ENV, timeoutMs: 10 * 60 * 1000 });
        const check = ok.code === 0
          ? await runCapture("git", ["-C", scratch, "apply", "--check", patchFile], { env: GIT_ENV, timeoutMs: 10 * 60 * 1000 })
          : { code: 1 };
        if (check.code === 0) result.patchesChecked += 1;
        else result.patchesFailed += 1;
      }
      for (const item of wt.untracked) {
        const out = path.join(wtDir, "untracked", item.rel);
        fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
        if (item.link !== undefined) fs.symlinkSync(item.link, out);
        else fs.writeFileSync(out, Buffer.from(item.base64, "base64"), { mode: 0o600 });
        result.untracked += 1;
      }
    }
  }
  return result;
}

// --------------------------------------------------------------- mirror

function newestIndex(set) {
  const dest = DESTINATIONS[set.destination];
  const names = [];
  for (const dir of [dest.localDir, dest.offsiteDir]) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      const parsed = parseSnapshotName(name);
      if (parsed?.set === set.name && parsed.ext === "index.json") names.push({ name, file: path.join(dir, name) });
    }
  }
  names.sort((a, b) => (a.name < b.name ? 1 : -1));
  return names[0]?.file ?? null;
}

async function rehearseMirror(set, pass, dir, { match, object }) {
  const indexFile = newestIndex(set);
  if (!indexFile) refuse("no index found for this mirror set");
  const index = await readMirrorIndex(indexFile, pass);
  const entries = Object.entries(index.entries).sort(([a], [b]) => (a < b ? -1 : 1));
  let chosen;
  if (set.destination === "work") {
    if (!Number.isInteger(object)) refuse("work mirror sets restore by --object <number>, never by name");
    chosen = entries[object - 1] ? [entries[object - 1]] : [];
  } else {
    if (!match) refuse("personal mirror sets restore by --match <text>");
    chosen = entries.filter(([rel]) => rel.toLowerCase().includes(String(match).toLowerCase()));
  }
  const dest = DESTINATIONS[set.destination];
  let restored = 0;
  for (const [rel, entry] of chosen) {
    const objectFile = [dest.localDir, dest.offsiteDir].map((folder) => path.join(folder, entry.object)).find((file) => fs.existsSync(file));
    if (!objectFile) refuse("an object named in the index was not found");
    const out = path.join(dir, `object-${String(restored + 1).padStart(3, "0")}`, set.destination === "work" ? "file" : rel);
    fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
    await restoreMirrorObject(objectFile, pass, out, { expectedSha256: entry.contentSha256 });
    restored += 1;
  }
  return { kind: "mirror", restored, indexEntries: entries.length };
}

// ------------------------------------------------------------------ CLI

export async function rehearse({ file, setName, match, object, pass = requirePassphrase(), dir = newRehearsalDir() }) {
  if (setName) {
    const set = SETS.find((item) => item.name === setName);
    if (!set || set.kind !== "mirror") refuse("--set names a mirror set");
    return { dir, ...(await rehearseMirror(set, pass, dir, { match, object })) };
  }
  if (!file || !fs.existsSync(file)) refuse("no such backup file");
  const parsed = parseSnapshotName(path.basename(file));
  if (!parsed?.data) refuse("not a Mac data snapshot");
  const set = setOfFile(file);
  if (parsed.ext.startsWith("tar")) return { dir, ...(await rehearseTar(file, pass, dir)) };
  if (parsed.ext === "sqlite.gz") return { dir, ...(await rehearseSqlite(file, pass, dir, set)) };
  if (parsed.ext === "git.json.gz") return { dir, ...(await rehearseGit(file, pass, dir)) };
  return refuse("unknown snapshot kind");
}

export async function listSnapshot(file, pass = requirePassphrase()) {
  const set = setOfFile(file);
  const manifest = await decryptManifest(findSibling(manifestNameFor(path.basename(file)), path.dirname(file)) ?? refuse("manifest not found"), pass);
  const work = set?.destination !== "personal";
  const lines = [`${manifest.kind} · set ${manifest.set}${manifest.partition ? ` · month ${manifest.partition}` : ""} · taken ${manifest.takenAt}`];
  if (manifest.kind === "mac-tar") {
    lines.push(`${manifest.entries.length} entries · ${manifest.tarEntries} archive entries · ${manifest.unstable?.length ?? 0} unstable · ${manifest.vanished?.length ?? 0} vanished`);
    if (!work) for (const [rel, size] of manifest.entries) lines.push(`  ${rel} (${size} bytes)`);
  } else if (manifest.kind === "mac-sqlite") {
    lines.push(`${Object.keys(manifest.tables).length} tables · ${manifest.rows} rows · integrity ${manifest.integrityOk ? "ok" : "FAILED"}`);
  } else if (manifest.kind === "mac-git") {
    lines.push(`${manifest.repos.length} repos · ${manifest.anchor ? "anchor (full history)" : "incremental on its anchor"}`);
    if (!work) for (const repo of manifest.repos) lines.push(`  ${repo.rel}: ${repo.refs} refs, ${repo.worktrees} worktrees, ${repo.untracked} untracked`);
  }
  return lines;
}

async function main() {
  const args = process.argv.slice(2);
  const valueOf = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  if (args.includes("--clean-rehearsal")) {
    console.log(`Removed ${cleanRehearsals()} rehearsal folder(s).`);
    return 0;
  }
  if (args.includes("--list")) {
    for (const line of await listSnapshot(valueOf("--list"))) console.log(line);
    return 0;
  }
  if (!args.includes("--rehearse")) {
    console.error("Usage: mac-restore.mjs --rehearse <file.enc> | --rehearse --set <mirror> --match <text>|--object <n> | --list <file.enc> | --clean-rehearsal");
    console.error("There is no live-overwrite mode; see docs/USER-MANUAL.md.");
    return 2;
  }
  const file = args.find((arg, index) => !arg.startsWith("--") && !["--set", "--match", "--object"].includes(args[index - 1]));
  const objectValue = valueOf("--object");
  const result = await rehearse({ file, setName: valueOf("--set"), match: valueOf("--match"), object: objectValue === undefined ? undefined : Number(objectValue) });
  const { dir, ...counts } = result;
  console.log(`Rehearsal folder: ${dir}`);
  console.log(Object.entries(counts).map(([key, value]) => `${key} ${value}`).join(" · "));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code), (error) => {
    console.error(`!! ${error.code ?? error.name}: ${error.message}`);
    process.exit(1);
  });
}

export { snapshotName };
