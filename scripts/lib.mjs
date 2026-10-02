/**
 * Shared plumbing for the church data backups.
 *
 * The encryption, rotation and file-permission behaviour here is copied
 * deliberately from "Family budget/scripts/backup.mjs", which has been running
 * nightly since July 16 2026. Where this file differs, the difference is a
 * fix, not a preference:
 *
 *   - it writes a heartbeat (the budget job does not, which is why its silent
 *     failure on July 23 2026 went unnoticed for four days), and
 *   - it synchronizes encrypted files off the Mac with retry and verification.
 */
import { execFileSync, spawn as spawnChild, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";

export const HOME = os.homedir();
export const BACKUP_DIR = process.env.CHURCH_BACKUP_DIR ?? path.join(HOME, "Backups", "church-data");
const STORAGE_CONFIG = process.env.ANTHONY_STORAGE_CONFIG ?? path.join(HOME, "Projects", "docs", "STORAGE-PATHS.json");
function storagePath(name, fallback) {
  try {
    const parsed = JSON.parse(fs.readFileSync(STORAGE_CONFIG, "utf8"));
    return parsed?.[name] || fallback;
  } catch {
    return fallback;
  }
}
/** The Drive sync root — if this is missing, Drive is not mounted or signed in. */
export const OFFSITE_ROOT = process.env.CHURCH_BACKUP_OFFSITE_ROOT ?? storagePath(
  "googleDriveMyDrive",
  path.join(HOME, "Google Drive", "My Drive"),
);
export const OFFSITE_DIR =
  process.env.CHURCH_BACKUP_OFFSITE ?? path.join(OFFSITE_ROOT, "Automation", "Backups", "church-data");
export const DEFAULT_OFFSITE_LEDGER = path.join(BACKUP_DIR, ".offsite-verified.json");
export const OFFSITE_LEDGER =
  process.env.CHURCH_BACKUP_VERIFIED_LEDGER ?? DEFAULT_OFFSITE_LEDGER;
export const HEARTBEAT =
  process.env.CHURCH_BACKUP_HEARTBEAT ?? path.join(HOME, "Automation", "heartbeats.jsonl");
export const JOB = "church-data-backup";

export const KEEP_DAILY = 14;
export const KEEP_WEEKLY = 8;

export function makeLedgerRow({ name, size, sha256, mtime, mtimeMs, verifiedAt, sourceMtimeMs, sourceStamp }) {
  const row = {
    name,
    size: Number(size),
    sha256,
    mtime: typeof mtime === "string" ? mtime : new Date(mtime).toISOString(),
    mtimeMs: mtimeMs !== undefined ? Number(mtimeMs) : new Date(mtime).getTime(),
    verifiedAt: typeof verifiedAt === "string" ? verifiedAt : new Date(verifiedAt).toISOString(),
  };
  // Only the Mac data job records this (syncOffsiteOnce sourceCheck), so the
  // church ledger's row shape is unchanged.
  if (sourceMtimeMs !== undefined) row.sourceMtimeMs = Number(sourceMtimeMs);
  if (sourceStamp !== undefined) row.sourceStamp = String(sourceStamp);
  row.fileName = row.name;
  row.SHA256 = row.sha256;
  row.verified_at = row.verifiedAt;
  return row;
}

export function loadLedger(ledgerPath = OFFSITE_LEDGER) {
  if (!fs.existsSync(ledgerPath)) {
    return { ledger: {}, corrupt: false };
  }
  try {
    const raw = fs.readFileSync(ledgerPath, "utf8");
    const parsed = JSON.parse(raw);
    const ledger = {};
    if (Array.isArray(parsed)) {
      for (const row of parsed) {
        if (row && typeof row === "object" && (row.name || row.fileName)) {
          const name = row.name || row.fileName;
          ledger[name] = makeLedgerRow({
            name,
            size: row.size,
            sha256: row.sha256 ?? row.SHA256,
            mtime: row.mtime,
            mtimeMs: row.mtimeMs,
            verifiedAt: row.verifiedAt ?? row.verified_at,
            sourceMtimeMs: row.sourceMtimeMs,
            sourceStamp: row.sourceStamp,
          });
        }
      }
    } else if (parsed && typeof parsed === "object") {
      const entries = parsed.files && typeof parsed.files === "object" ? parsed.files : parsed;
      for (const [key, row] of Object.entries(entries)) {
        if (row && typeof row === "object") {
          const name = row.name || row.fileName || key;
          ledger[name] = makeLedgerRow({
            name,
            size: row.size,
            sha256: row.sha256 ?? row.SHA256,
            mtime: row.mtime,
            mtimeMs: row.mtimeMs,
            verifiedAt: row.verifiedAt ?? row.verified_at,
            sourceMtimeMs: row.sourceMtimeMs,
            sourceStamp: row.sourceStamp,
          });
        }
      }
    } else {
      return { ledger: {}, corrupt: true };
    }
    return { ledger, corrupt: false };
  } catch {
    return { ledger: {}, corrupt: true };
  }
}

export function saveLedgerAtomic(ledgerPath = OFFSITE_LEDGER, newRows = {}) {
  const dir = path.dirname(ledgerPath);
  fs.mkdirSync(dir, { recursive: true });

  const { ledger: currentLedger } = loadLedger(ledgerPath);
  const merged = { ...currentLedger, ...newRows };
  for (const [key, val] of Object.entries(newRows)) {
    if (val === null || val === undefined) {
      delete merged[key];
    }
  }

  const tempPath = `${ledgerPath}.tmp-${process.pid}-${Date.now()}`;
  const data = JSON.stringify(merged, null, 2);
  const fd = fs.openSync(tempPath, "w", 0o600);
  try {
    fs.writeFileSync(fd, data, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tempPath, ledgerPath);
  return merged;
}

export const DEFAULT_VERIFY_SLICE = 12;
export const VERIFY_SLICE = Number(
  process.env.CHURCH_BACKUP_VERIFY_SLICE ?? DEFAULT_VERIFY_SLICE
);

export function canRotateBackups(offsite) {
  return Boolean(
    offsite &&
    offsite.ok === true &&
    (offsite.pending ?? 0) === 0 &&
    (offsite.expired ?? 0) === 0
  );
}

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

export function isLedgerRowValid({
  row,
  targetStat,
  sourceStat,
  now = Date.now(),
  maxAgeMs = THIRTY_DAYS_MS,
}) {
  if (!row) return false;
  if (!targetStat || !sourceStat) return false;

  if (row.size === undefined || targetStat.size !== row.size || sourceStat.size !== row.size) {
    return false;
  }

  const targetIso = targetStat.mtime instanceof Date
    ? targetStat.mtime.toISOString()
    : new Date(targetStat.mtime).toISOString();
  const mtimeMatches =
    (row.mtime && row.mtime === targetIso) ||
    (row.mtimeMs !== undefined && Number(row.mtimeMs) === Number(targetStat.mtimeMs)) ||
    (row.mtime && new Date(row.mtime).getTime() === Math.floor(targetStat.mtimeMs));
  if (!mtimeMatches) return false;

  if (!row.verifiedAt) return false;
  const verifiedTime = new Date(row.verifiedAt).getTime();
  if (Number.isNaN(verifiedTime)) return false;
  if (now - verifiedTime > maxAgeMs) return false;

  return true;
}

/**
 * PostgreSQL identifiers are limited to 63 bytes. Scratch-table names include
 * both the source schema and table name, so historical protected schemas can
 * otherwise truncate to the same identifier. Keep the readable beginning and
 * append a stable digest of the full source identity.
 */
export function rehearsalTableName(sourceName) {
  const readable = sourceName.replace(/\./g, "__");
  if (Buffer.byteLength(readable, "utf8") <= 63) return readable;

  const suffix = createHash("sha256").update(sourceName).digest("hex").slice(0, 16);
  let prefix = readable;
  while (Buffer.byteLength(`${prefix}__${suffix}`, "utf8") > 63) {
    prefix = prefix.slice(0, -1);
  }
  return `${prefix}__${suffix}`;
}

/**
 * A snapshot keeps column metadata for every table, including empty ones.
 * Use it when creating a scratch table: there is no first row to infer from.
 */
export function rehearsalColumnNames(sourceName, rows, ddlColumns = []) {
  if (Array.isArray(rows) && rows.length > 0) return Object.keys(rows[0]);
  const [schema, table] = sourceName.split(".");
  return Array.isArray(ddlColumns)
    ? ddlColumns
      .filter((column) => column?.table_schema === schema && column?.table_name === table)
      .map((column) => String(column.column_name))
    : [];
}

/** The passphrase env var name. Named, so it never lands on a command line. */
const PASS_ENV = "CHURCH_BACKUP_PASSPHRASE";
const KEYCHAIN_ACCOUNT = process.env.USER || os.userInfo().username;

// ---------------------------------------------------------------- credentials

/** Read one secret from the macOS Keychain. Returns "" when absent. */
export function keychain(service, exec = execFileSync) {
  try {
    return exec("/usr/bin/security", ["find-generic-password", "-a", KEYCHAIN_ACCOUNT, "-s", service, "-w"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

export const PASSPHRASE_SERVICE = "church-backup-passphrase";

function passphraseUnavailable() {
  const error = new Error(
    `The backup passphrase could not be read from the Keychain (${PASSPHRASE_SERVICE}). ` +
      "Nothing was generated or overwritten. Unlock the login keychain and run again."
  );
  error.code = "PASSPHRASE_UNAVAILABLE";
  return error;
}

/**
 * The passphrase for any job that already has encrypted backups (the Mac data
 * job always does: it shares the church passphrase). It never generates and
 * never writes the Keychain, because a new passphrase would silently make
 * every earlier .enc file, and every mirror object name, unreadable.
 */
export function requirePassphrase({ env = process.env, exec = execFileSync } = {}) {
  const fromEnv = env.BACKUP_PASSPHRASE?.trim();
  if (fromEnv) return fromEnv;
  const existing = keychain(PASSPHRASE_SERVICE, exec);
  if (existing) return existing;
  throw passphraseUnavailable();
}

/**
 * True when `dir` holds any .enc file. Fails closed: only a folder that is
 * genuinely absent counts as "no backups"; a folder that exists but cannot be
 * read counts as "backups may exist".
 */
function holdsEncryptedFiles(dir) {
  try {
    return fs.readdirSync(dir).some((name) => name.endsWith(".enc"));
  } catch (error) {
    return error?.code !== "ENOENT";
  }
}

/**
 * Every place an encrypted file made with this passphrase may live. An
 * unmounted Drive counts as "backups may exist": a fresh first run must be
 * done with Drive signed in, so its folders can genuinely be seen empty.
 */
function anyEncryptedBackups(env = process.env) {
  const macDir = env.MAC_BACKUP_DIR ?? path.join(HOME, "Backups", "mac-data");
  const macRoot = env.MAC_BACKUP_OFFSITE_ROOT ?? OFFSITE_ROOT;
  for (const root of new Set([OFFSITE_ROOT, macRoot])) {
    if (!fs.existsSync(root)) return true;
  }
  return [
    BACKUP_DIR,
    OFFSITE_DIR,
    path.join(macDir, "personal"),
    path.join(macDir, "work"),
    env.MAC_BACKUP_PERSONAL_OFFSITE ?? path.join(macRoot, "Automation", "Backups", "mac-data"),
    env.MAC_BACKUP_WORK_OFFSITE ?? path.join(macRoot, "Work", "OptimuMedicine", "Backups", "mac-work-data"),
  ].some(holdsEncryptedFiles);
}

/**
 * The backup passphrase. Generated once and stored in the Keychain on first
 * run, because a backup nobody can decrypt is not a backup — and a passphrase
 * we invent per-run would make every previous file unreadable.
 *
 * Generation is an explicit first-run step only: it needs
 * CHURCH_BACKUP_ALLOW_NEW_PASSPHRASE=1 AND no encrypted backup anywhere this
 * passphrase is used (church and Mac folders, local and Drive; an unreadable
 * folder counts as "backups may exist"). Otherwise an empty Keychain read is a
 * failure (PASSPHRASE_UNAVAILABLE), never a reason to invent a replacement.
 */
export function passphrase({
  env = process.env,
  exec = execFileSync,
  backupsExist = () => anyEncryptedBackups(env),
} = {}) {
  const fromEnv = env.BACKUP_PASSPHRASE?.trim();
  if (fromEnv) return fromEnv;

  const existing = keychain(PASSPHRASE_SERVICE, exec);
  if (existing) return existing;

  if (env.CHURCH_BACKUP_ALLOW_NEW_PASSPHRASE !== "1" || backupsExist()) throw passphraseUnavailable();

  const generated = exec("/usr/bin/openssl", ["rand", "-base64", "32"], {
    encoding: "utf8",
  }).trim();
  exec(
    "/usr/bin/security",
    ["add-generic-password", "-U", "-a", os.userInfo().username, "-s", PASSPHRASE_SERVICE, "-w", generated],
    { stdio: ["ignore", "ignore", "ignore"] }
  );
  console.log(
    "A new backup passphrase was generated and saved to your Keychain as\n" +
      '  "church-backup-passphrase"\n' +
      "IMPORTANT: copy it into your password manager. Backups in Google Drive are\n" +
      "useless without it if this Mac is ever lost. Reveal it with:\n" +
      "  security find-generic-password -a \"$USER\" -s church-backup-passphrase -w"
  );
  return generated;
}

// ---------------------------------------------------------------- encryption

/**
 * Encrypt a Buffer straight to disk. The plaintext only ever exists in memory
 * and in the pipe to openssl — it is never written unencrypted, not even to a
 * temp file. Write is atomic: encrypt to .tmp, chmod, then rename.
 */
export function encryptTo(finalPath, plaintext, pass) {
  const tempPath = `${finalPath}.tmp`;
  const result = spawnSync(
    "/usr/bin/openssl",
    ["enc", "-aes-256-cbc", "-pbkdf2", "-md", "sha256", "-salt", "-pass", `env:${PASS_ENV}`, "-out", tempPath],
    {
      input: plaintext,
      env: { ...process.env, [PASS_ENV]: pass },
      stdio: ["pipe", "ignore", "pipe"],
    }
  );
  if (result.status !== 0) {
    fs.rmSync(tempPath, { force: true });
    throw new Error(`OpenSSL could not encrypt ${path.basename(finalPath)}`);
  }
  fs.chmodSync(tempPath, 0o600);
  fs.renameSync(tempPath, finalPath);
}

/**
 * Write a backup file as plain bytes (Anthony's decision of 2026-10-02: no
 * encryption). Atomic like encryptTo: .tmp, chmod 0600, then rename.
 */
export function writePlainTo(finalPath, data) {
  const tempPath = `${finalPath}.tmp`;
  try {
    fs.writeFileSync(tempPath, data, { mode: 0o600 });
    fs.chmodSync(tempPath, 0o600);
    fs.renameSync(tempPath, finalPath);
  } catch (error) {
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
}

/**
 * The church job's backup files: plain `.json` and `.sqlite` since
 * 2026-10-02, and the older encrypted `.json.enc` and `.sqlite.enc`. Hidden
 * files (the ledger, the lock) never count.
 */
export function isChurchBackupName(name) {
  return !name.startsWith(".") && /\.(json|sqlite)(\.enc)?$/.test(name);
}

/**
 * Read a church backup file: plain files as they are; the older .enc files
 * are decrypted, and only then is the Keychain key looked up.
 */
export function readBackupFile(file) {
  return file.endsWith(".enc") ? decryptFrom(file, passphrase()) : fs.readFileSync(file);
}

/** Decrypt a .enc file back to a Buffer (older backups). Plain files are returned as they are. */
export function decryptFrom(inputPath, pass) {
  if (!inputPath.endsWith(".enc")) return fs.readFileSync(inputPath);
  const result = spawnSync(
    "/usr/bin/openssl",
    ["enc", "-d", "-aes-256-cbc", "-pbkdf2", "-md", "sha256", "-pass", `env:${PASS_ENV}`, "-in", inputPath],
    { env: { ...process.env, [PASS_ENV]: pass }, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 512 * 1024 * 1024 }
  );
  if (result.status !== 0) {
    throw new Error(
      `Could not decrypt ${path.basename(inputPath)} — wrong passphrase, or the file is damaged.`
    );
  }
  return result.stdout;
}

const OPENSSL_ENC_ARGS = ["enc", "-aes-256-cbc", "-pbkdf2", "-md", "sha256", "-salt", "-pass", `env:${PASS_ENV}`];
const OPENSSL_DEC_ARGS = ["enc", "-d", "-aes-256-cbc", "-pbkdf2", "-md", "sha256", "-pass", `env:${PASS_ENV}`];

function waitForExit(child) {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
}

/**
 * Stream plaintext straight into openssl, so a set larger than memory is
 * encrypted without any plaintext touching the disk. The SHA-256 and byte
 * count are of the plaintext as received (before the optional gzip), which is
 * what checkSnapshot compares after decrypting and gunzipping.
 *
 * Same cipher and arguments as encryptTo, so `decryptFrom` and a plain
 * `openssl enc -d` both open the result. Atomic: .tmp, chmod 0600, rename. On
 * any error or abort, openssl is killed and the .tmp is removed.
 */
export async function encryptStreamTo(finalPath, readable, pass, { signal, gzip = false } = {}) {
  const tempPath = `${finalPath}.tmp`;
  const hash = createHash("sha256");
  let plaintextBytes = 0;
  const counter = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      plaintextBytes += chunk.length;
      callback(null, chunk);
    },
  });

  const openssl = spawnChild("/usr/bin/openssl", [...OPENSSL_ENC_ARGS, "-out", tempPath], {
    env: { ...process.env, [PASS_ENV]: pass },
    stdio: ["pipe", "ignore", "pipe"],
  });
  openssl.stderr.resume();
  const exited = waitForExit(openssl);
  const onAbort = () => openssl.kill("SIGKILL");
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    if (signal?.aborted) throw Object.assign(new Error("encryption aborted"), { code: "ABORT_ERR" });
    const stages = [readable, counter];
    if (gzip) stages.push(zlib.createGzip({ level: 6 }));
    stages.push(openssl.stdin);
    await pipeline(stages, signal ? { signal } : {});
    const { code, signal: killedBy } = await exited;
    if (code !== 0) {
      throw Object.assign(new Error(`OpenSSL could not encrypt ${path.basename(finalPath)}`), {
        code: killedBy ? "ABORT_ERR" : "ENCRYPT_FAILED",
      });
    }
    fs.chmodSync(tempPath, 0o600);
    const encryptedBytes = fs.statSync(tempPath).size;
    fs.renameSync(tempPath, finalPath);
    return { plaintextSha256: hash.digest("hex"), plaintextBytes, encryptedBytes };
  } catch (error) {
    openssl.kill("SIGKILL");
    readable.destroy?.();
    await exited.catch(() => {});
    fs.rmSync(tempPath, { force: true });
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Stream bytes into a plain backup file (the Mac data job since 2026-10-02,
 * when Anthony chose no encryption). Same contract as encryptStreamTo:
 * returns the SHA-256 and size of the content as received (before the
 * optional gzip) and the stored size; writes .tmp, chmod 0600, renames; on
 * any error or abort the .tmp is removed.
 */
export async function writeStreamTo(finalPath, readable, { signal, gzip = false } = {}) {
  const tempPath = `${finalPath}.tmp`;
  const hash = createHash("sha256");
  let contentBytes = 0;
  const counter = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      contentBytes += chunk.length;
      callback(null, chunk);
    },
  });
  try {
    if (signal?.aborted) throw Object.assign(new Error("write aborted"), { code: "ABORT_ERR" });
    const stages = [readable, counter];
    if (gzip) stages.push(zlib.createGzip({ level: 6 }));
    stages.push(fs.createWriteStream(tempPath, { mode: 0o600, flags: "wx" }));
    await pipeline(stages, signal ? { signal } : {});
    fs.chmodSync(tempPath, 0o600);
    const storedBytes = fs.statSync(tempPath).size;
    fs.renameSync(tempPath, finalPath);
    return { contentSha256: hash.digest("hex"), contentBytes, storedBytes };
  } catch (error) {
    readable.destroy?.();
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
}

/** Read a stored backup file as a stream, in the same shape as decryptStream. */
export function readStoredStream(file) {
  const stream = fs.createReadStream(file);
  const done = new Promise((resolve, reject) => {
    stream.once("end", resolve);
    stream.once("close", resolve);
    stream.once("error", reject);
  });
  done.catch(() => {});
  return { stream, done, kill: () => stream.destroy() };
}

/**
 * Decrypt a .enc file as a stream (for files too big for decryptFrom's 512 MB
 * buffer). `done` resolves when openssl exits cleanly and rejects on a wrong
 * passphrase or a damaged file, so a caller must await it before trusting
 * whatever it read from `stream`.
 */
export function decryptStream(inputPath, pass) {
  const openssl = spawnChild("/usr/bin/openssl", [...OPENSSL_DEC_ARGS, "-in", inputPath], {
    env: { ...process.env, [PASS_ENV]: pass },
    stdio: ["ignore", "pipe", "pipe"],
  });
  openssl.stderr.resume();
  const done = waitForExit(openssl).then(({ code }) => {
    if (code !== 0) {
      throw Object.assign(
        new Error(`Could not decrypt ${path.basename(inputPath)} — wrong passphrase, or the file is damaged.`),
        { code: "DECRYPT_FAILED" }
      );
    }
  });
  return { stream: openssl.stdout, done, kill: () => openssl.kill("SIGKILL") };
}

// ------------------------------------------------------------------ locations

export function ensureBackupDir() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
  // mkdir's mode is masked by umask and is a no-op when the directory already
  // exists, so this chmod is the line that actually enforces 0700.
  fs.chmodSync(BACKUP_DIR, 0o700);
  return BACKUP_DIR;
}

const DIGEST_CHUNK_BYTES = 8 * 1024 * 1024;

/**
 * SHA-256 of a file. The default path hashes in 8 MiB chunks, because a single
 * readFileSync fails above 2 GiB and holds the whole file in memory. An
 * injected readFile keeps the old whole-file behaviour, so every test seam
 * that fakes a busy Drive read still works unchanged.
 */
export function fileDigest(filePath, readFile = fs.readFileSync) {
  if (readFile !== fs.readFileSync) {
    return createHash("sha256").update(readFile(filePath)).digest("hex");
  }
  const hash = createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const chunk = Buffer.allocUnsafe(DIGEST_CHUNK_BYTES);
    for (;;) {
      const read = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      hash.update(chunk.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

export function compareFiles(left, right, readFile = fs.readFileSync, statFile = fs.statSync) {
  if (!fs.existsSync(right)) return { match: false };
  if (statFile(left).size !== statFile(right).size) return { match: false };
  const leftDigest = fileDigest(left, readFile);
  const rightDigest = fileDigest(right, readFile);
  return { match: leftDigest === rightDigest, leftDigest, rightDigest };
}

export function filesMatch(left, right, readFile = fs.readFileSync, statFile = fs.statSync) {
  return compareFiles(left, right, readFile, statFile).match;
}

/**
 * Error codes that mean "the Drive mount was busy", not "this file is bad".
 *
 * Observed 2026-08-31 and 2026-09-01: the 03:30 run reported five files
 * failing with `Unknown system error -11` while the mount was present and
 * signed in. Checked afterwards, all 136 encrypted backups were on Drive at
 * matching sizes and read back cleanly, so nothing was actually lost. The
 * File Provider mount had simply not finished materializing those paths when
 * the sync read them, and it caught up minutes later.
 *
 * libuv has no name for macOS errno 11 (EDEADLK), so Node surfaces the code
 * as the literal string "Unknown system error -11"; that prefix is matched
 * rather than the exact number so a neighbouring unmapped errno behaves the
 * same way.
 *
 * This does NOT soften a missing or signed-out mount. That is still checked
 * first and still throws DRIVE_UNAVAILABLE, because the project contract
 * treats an absent mount as a real redundancy failure.
 */
const TRANSIENT_OFFSITE_CODES = new Set([
  "EAGAIN", "EBUSY", "EDEADLK", "EINTR", "EIO", "ENOTCONN", "ETIMEDOUT",
]);

function isTransientOffsiteError(error) {
  const code = error?.code;
  if (typeof code !== "string") return false;
  return TRANSIENT_OFFSITE_CODES.has(code) || code.startsWith("Unknown system error");
}

/** Synchronize every retained encrypted backup to an available Drive mount. */
export function syncOffsiteOnce({
  sourceDir = BACKUP_DIR,
  offsiteRoot = OFFSITE_ROOT,
  offsiteDir = OFFSITE_DIR,
  ledgerPath = (sourceDir === BACKUP_DIR && process.env.CHURCH_BACKUP_VERIFIED_LEDGER)
    ? process.env.CHURCH_BACKUP_VERIFIED_LEDGER
    : path.join(sourceDir, ".offsite-verified.json"),
  deepVerify = Boolean(process.env.CHURCH_BACKUP_DEEP_VERIFY === "1"),
  verifySlice = Number(process.env.CHURCH_BACKUP_VERIFY_SLICE ?? DEFAULT_VERIFY_SLICE),
  slice = verifySlice,
  now = Date.now(),
  maxAgeMs = THIRTY_DAYS_MS,
  // Default is one try plus three retries, so the last of the three waits
  // (2, 4, 8 seconds) still runs before a file is counted as a failure.
  fileAttempts = Number(process.env.CHURCH_BACKUP_OFFSITE_FILE_ATTEMPTS ?? 4),
  fileBackoffMs = Number(process.env.CHURCH_BACKUP_OFFSITE_FILE_BACKOFF_MS ?? 2_000),
  waitSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  // Injectable so a test can reproduce a busy mount. Production always uses
  // the real copy; a transient Drive error cannot be provoked on demand.
  copyFile = fs.copyFileSync,
  readFile = fs.readFileSync,
  statFile = fs.statSync,
  // Mac data job only: remember the local file's identity (size, mtime, ctime,
  // inode) in each ledger row and re-copy when any of it changes, so a
  // rewritten local file can never be treated as verified on the strength of
  // an equal size and an old row. ctime and inode cannot be set back by a
  // tool that restores mtime, and an atomic rename always changes the inode.
  sourceCheck = false,
  // Which local files are backups to copy (the Mac job passes its own names).
  isBackupFile = isChurchBackupName,
} = {}) {
  if (!fs.existsSync(offsiteRoot)) {
    const error = new Error("Google Drive is not mounted or signed in");
    error.code = "DRIVE_UNAVAILABLE";
    throw error;
  }

  fs.mkdirSync(offsiteDir, { recursive: true });

  // Sweep stale *.tmp-* files older than one day out of the destination directory
  const ONE_DAY_MS = 24 * 60 * 60 * 1000;
  try {
    const entries = fs.readdirSync(offsiteDir);
    for (const entry of entries) {
      if (entry.includes(".tmp-")) {
        const entryPath = path.join(offsiteDir, entry);
        try {
          const entryStat = statFile(entryPath);
          if (entryStat.isFile() && (now - entryStat.mtimeMs > ONE_DAY_MS)) {
            fs.rmSync(entryPath, { force: true });
          }
        } catch {
          // Ignore errors cleaning up individual temp files
        }
      }
    }
  } catch {
    // Ignore errors listing offsite directory for temp sweep
  }

  const files = fs.readdirSync(sourceDir).filter((name) => isBackupFile(name)).sort();
  const perFileTries = Number.isInteger(fileAttempts) && fileAttempts > 0 ? fileAttempts : 4;
  let copied = 0;
  let verified = 0;
  let verifiedByRead = 0;
  let verifiedByLedger = 0;
  let pending = 0;
  let expired = 0;
  let recovered = 0;
  const failures = [];

  const effectiveLedgerPath =
    ledgerPath ??
    ((sourceDir === BACKUP_DIR && process.env.CHURCH_BACKUP_VERIFIED_LEDGER)
      ? process.env.CHURCH_BACKUP_VERIFIED_LEDGER
      : path.join(sourceDir, ".offsite-verified.json"));

  const { ledger: initialLedger, corrupt: ledgerCorrupt } = loadLedger(effectiveLedgerPath);
  const ledger = ledgerCorrupt ? {} : initialLedger;
  const newLedgerRows = {};

  const stampOf = (stat) => `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
  const sourceMark = (source) => {
    if (!sourceCheck) return {};
    const stat = statFile(source);
    return { sourceMtimeMs: stat.mtimeMs, sourceStamp: stampOf(stat) };
  };

  const persistRow = (row) => {
    newLedgerRows[row.name] = row;
    saveLedgerAtomic(effectiveLedgerPath, { [row.name]: row });
  };

  const needCopy = [];
  const existingCandidates = [];

  for (const name of files) {
    const source = path.join(sourceDir, name);
    const target = path.join(offsiteDir, name);
    const sourceStat = statFile(source);
    const targetExists = fs.existsSync(target);
    const targetStat = targetExists ? statFile(target) : null;
    const ledgerRow = ledger[name];

    if (!targetExists) {
      needCopy.push({ name, source, target, reason: "missing" });
      continue;
    }

    if (targetStat.size !== sourceStat.size) {
      needCopy.push({ name, source, target, reason: "size_mismatch" });
      continue;
    }

    if (sourceCheck && ledgerRow && ledgerRow.sourceStamp !== stampOf(sourceStat)) {
      needCopy.push({ name, source, target, reason: "source_changed" });
      continue;
    }

    if (ledgerRow) {
      const targetIso = targetStat.mtime instanceof Date
        ? targetStat.mtime.toISOString()
        : new Date(targetStat.mtime).toISOString();
      const mtimeMatches =
        (ledgerRow.mtime && ledgerRow.mtime === targetIso) ||
        (ledgerRow.mtimeMs !== undefined && Number(ledgerRow.mtimeMs) === Number(targetStat.mtimeMs)) ||
        (ledgerRow.mtime && new Date(ledgerRow.mtime).getTime() === Math.floor(targetStat.mtimeMs));

      if (ledgerRow.size !== sourceStat.size || ledgerRow.size !== targetStat.size || !mtimeMatches) {
        // Ledger mismatch: go straight to copy branch. Never call old filesMatch on evicted files.
        needCopy.push({ name, source, target, reason: "ledger_mismatch" });
        continue;
      }
    }

    existingCandidates.push({ name, source, target, targetStat, sourceStat, ledgerRow });
  }

  // Phase 1: Handle new and changed files
  for (const { name, source, target } of needCopy) {
    let lastError;
    for (let attempt = 1; attempt <= perFileTries; attempt += 1) {
      try {
        const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
        try {
          copyFile(source, temp);
          fs.chmodSync(temp, 0o600);
          fs.renameSync(temp, target);
          const targetStat = statFile(target);
          // Genuine read of DESTINATION file:
          const targetDigest = fileDigest(target, readFile);
          const sourceDigest = fileDigest(source, readFile);
          if (targetDigest !== sourceDigest) {
            throw new Error(`verification failed for ${name}: digest mismatch after copy`);
          }
          const row = makeLedgerRow({
            name,
            size: targetStat.size,
            sha256: targetDigest,
            mtime: targetStat.mtime,
            mtimeMs: targetStat.mtimeMs,
            verifiedAt: new Date(now).toISOString(),
            ...sourceMark(source),
          });
          persistRow(row);
          copied += 1;
          verifiedByRead += 1;
          if (attempt > 1) recovered += 1;
        } finally {
          fs.rmSync(temp, { force: true });
        }
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        if (!isTransientOffsiteError(error) || attempt === perFileTries) break;
        waitSync(Math.max(0, fileBackoffMs * 2 ** (attempt - 1)));
      }
    }
    if (lastError) {
      failures.push({
        name,
        code: lastError.code ?? lastError.name ?? "Error",
        transient: isTransientOffsiteError(lastError),
      });
    }
  }

  // Phase 2: Rotating read slice for existing files
  const groupA = [];
  const groupB = [];
  const validUntouched = [];

  for (const item of existingCandidates) {
    if (!item.ledgerRow) {
      groupA.push(item);
    } else if (deepVerify) {
      groupB.push(item);
    } else {
      const verifiedTime = new Date(item.ledgerRow.verifiedAt).getTime();
      const isExpired = Number.isNaN(verifiedTime) || (now - verifiedTime > maxAgeMs);
      if (isExpired) {
        groupB.push(item);
      } else {
        validUntouched.push(item);
      }
    }
  }

  // Sort files with no ledger row at all before those with oldest verifiedAt.
  groupA.sort((a, b) => a.name.localeCompare(b.name));
  groupB.sort((a, b) => {
    const timeA = new Date(a.ledgerRow?.verifiedAt).getTime() || 0;
    const timeB = new Date(b.ledgerRow?.verifiedAt).getTime() || 0;
    if (timeA !== timeB) return timeA - timeB;
    return a.name.localeCompare(b.name);
  });

  // Rationale: all rows created on the same bootstrap day would otherwise expire on the same night and recreate the exact burst that broke this job.
  const readCandidates = [...groupA, ...groupB];
  const sliceCap = deepVerify
    ? Infinity
    : (Number.isInteger(slice) && slice >= 0 ? slice : DEFAULT_VERIFY_SLICE);
  const toRead = readCandidates.slice(0, sliceCap);
  const notRead = readCandidates.slice(sliceCap);

  for (const { name, source, target, targetStat } of toRead) {
    let lastError;
    for (let attempt = 1; attempt <= perFileTries; attempt += 1) {
      try {
        // Genuine read of DESTINATION file:
        const targetDigest = fileDigest(target, readFile);
        const sourceDigest = fileDigest(source, readFile);
        if (targetDigest !== sourceDigest) {
          // Destination file is damaged or stale: re-copy straight away
          const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
          try {
            copyFile(source, temp);
            fs.chmodSync(temp, 0o600);
            fs.renameSync(temp, target);
            const newTargetStat = statFile(target);
            const copiedDigest = fileDigest(target, readFile);
            if (copiedDigest !== sourceDigest) {
              throw new Error(`verification failed for ${name}: digest mismatch after copy`);
            }
            const row = makeLedgerRow({
              name,
              size: newTargetStat.size,
              sha256: copiedDigest,
              mtime: newTargetStat.mtime,
              mtimeMs: newTargetStat.mtimeMs,
              verifiedAt: new Date(now).toISOString(),
              ...sourceMark(source),
            });
            persistRow(row);
            copied += 1;
            verifiedByRead += 1;
            if (attempt > 1) recovered += 1;
          } finally {
            fs.rmSync(temp, { force: true });
          }
        } else {
          const row = makeLedgerRow({
            name,
            size: targetStat.size,
            sha256: targetDigest,
            mtime: targetStat.mtime,
            mtimeMs: targetStat.mtimeMs,
            verifiedAt: new Date(now).toISOString(),
            ...sourceMark(source),
          });
          persistRow(row);
          verifiedByRead += 1;
          verified += 1;
          if (attempt > 1) recovered += 1;
        }
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        if (!isTransientOffsiteError(error) || attempt === perFileTries) break;
        waitSync(Math.max(0, fileBackoffMs * 2 ** (attempt - 1)));
      }
    }
    if (lastError) {
      failures.push({
        name,
        code: lastError.code ?? lastError.name ?? "Error",
        transient: isTransientOffsiteError(lastError),
      });
    }
  }

  // Phase 3: Record pending and expired counts
  for (const item of notRead) {
    if (!item.ledgerRow) {
      pending += 1;
    } else {
      expired += 1;
    }
  }

  for (const _item of validUntouched) {
    verifiedByLedger += 1;
    verified += 1;
  }

  // The post-loop re-check is bounded to the failed set on purpose, and the
  // bulk path must never read a destination outside the slice.
  // A cloud mount may land the correct bytes on its final attempt while still
  // reporting busy or failing the call (a known async race with cloud-backed mounts).
  // Re-checking only the handful of files that actually failed avoids reading all
  // destinations while recovering false-alarm copy errors. Wrap the read so that
  // an errno 11 (or any other error) there leaves the file failed rather than
  // throwing; a file that cannot be read simply stays a failure, as it does today.
  for (let index = failures.length - 1; index >= 0; index -= 1) {
    const failure = failures[index];
    const source = path.join(sourceDir, failure.name);
    const target = path.join(offsiteDir, failure.name);
    try {
      if (fs.existsSync(target)) {
        const targetStat = statFile(target);
        const sourceStat = statFile(source);
        if (targetStat.size === sourceStat.size) {
          const targetDigest = fileDigest(target, readFile);
          const sourceDigest = fileDigest(source, readFile);
          if (targetDigest === sourceDigest) {
            failures.splice(index, 1);
            verified += 1;
            verifiedByRead += 1;
            const row = makeLedgerRow({
              name: failure.name,
              size: targetStat.size,
              sha256: targetDigest,
              mtime: targetStat.mtime,
              mtimeMs: targetStat.mtimeMs,
              verifiedAt: new Date(now).toISOString(),
              ...sourceMark(source),
            });
            persistRow(row);
          }
        }
      }
    } catch {
      // An errno 11 or any other read error leaves the file failed.
    }
  }

  if (Object.keys(newLedgerRows).length > 0) {
    saveLedgerAtomic(effectiveLedgerPath, newLedgerRows);
  }

  if (failures.length) {
    const error = new Error(
      `${failures.length} encrypted file(s) failed: ${failures.slice(0, 3).map((item) => `${item.name} (${item.code})`).join(", ")}`
    );
    error.code = "OFFSITE_FILE_FAILURE";
    error.partial = {
      copied,
      verified,
      recovered,
      total: files.length,
      failed: failures.length,
      transient: failures.filter((item) => item.transient).length,
    };
    error.ledgerCorrupt = ledgerCorrupt;
    throw error;
  }

  return {
    copied,
    verified,
    verifiedByRead,
    verifiedByLedger,
    pending,
    expired,
    recovered,
    total: files.length,
    ledgerCorrupt,
  };
}

/** Retry the complete offsite sync and return a heartbeat-safe result. */
export async function syncOffsite({
  sourceDir = BACKUP_DIR,
  offsiteRoot = OFFSITE_ROOT,
  offsiteDir = OFFSITE_DIR,
  ledgerPath = (sourceDir === BACKUP_DIR && process.env.CHURCH_BACKUP_VERIFIED_LEDGER)
    ? process.env.CHURCH_BACKUP_VERIFIED_LEDGER
    : path.join(sourceDir, ".offsite-verified.json"),
  deepVerify = Boolean(process.env.CHURCH_BACKUP_DEEP_VERIFY === "1"),
  verifySlice = Number(process.env.CHURCH_BACKUP_VERIFY_SLICE ?? DEFAULT_VERIFY_SLICE),
  slice = verifySlice,
  now = Date.now(),
  maxAgeMs = THIRTY_DAYS_MS,
  attempts = Number(process.env.CHURCH_BACKUP_OFFSITE_ATTEMPTS ?? 3),
  delayMs = Number(process.env.CHURCH_BACKUP_OFFSITE_RETRY_MS ?? 20_000),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  fileAttempts,
  fileBackoffMs,
  waitSync,
  copyFile,
  readFile,
  statFile,
  sourceCheck,
  isBackupFile,
} = {}) {
  const effectiveLedgerPath =
    ledgerPath ??
    ((sourceDir === BACKUP_DIR && process.env.CHURCH_BACKUP_VERIFIED_LEDGER)
      ? process.env.CHURCH_BACKUP_VERIFIED_LEDGER
      : path.join(sourceDir, ".offsite-verified.json"));
  const tries = Number.isInteger(attempts) && attempts > 0 ? attempts : 3;
  let lastError;

  for (let attempt = 1; attempt <= tries; attempt += 1) {
    try {
      const result = syncOffsiteOnce({
        sourceDir,
        offsiteRoot,
        offsiteDir,
        ledgerPath: effectiveLedgerPath,
        deepVerify,
        verifySlice,
        slice,
        now,
        maxAgeMs,
        fileAttempts,
        fileBackoffMs,
        waitSync,
        copyFile,
        readFile,
        statFile,
        sourceCheck,
        isBackupFile,
      });
      return { ok: true, attempts: attempt, ...result };
    } catch (error) {
      lastError = error;
      if (attempt < tries) await sleep(Math.max(0, delayMs));
    }
  }

  return {
    ok: false,
    attempts: tries,
    verifiedByRead: 0,
    verifiedByLedger: 0,
    pending: 0,
    expired: 0,
    ...(lastError?.partial ?? {}),
    ledgerCorrupt: lastError?.ledgerCorrupt ?? false,
    error: `${lastError?.code ?? lastError?.name ?? "Error"}: ${String(lastError?.message ?? "offsite sync failed").slice(0, 160)}`,
  };
}

/** Promote Sunday's daily files independently so one failure cannot block sync. */
export function promoteWeeklyCopies(dir, date, week) {
  const files = fs.readdirSync(dir).filter((name) => name.startsWith(`daily-${date}-`) && isChurchBackupName(name));
  const failures = [];
  let copied = 0;

  for (const name of files) {
    const weekly = name.replace(`daily-${date}-`, `weekly-${week}-`);
    try {
      fs.copyFileSync(path.join(dir, name), path.join(dir, weekly));
      fs.chmodSync(path.join(dir, weekly), 0o600);
      copied += 1;
    } catch (error) {
      failures.push({ name, code: error.code ?? error.name ?? "Error" });
    }
  }

  return { copied, failures };
}

// ------------------------------------------------------------------- rotation

export function isoWeek(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/**
 * Keep the newest `keep` backups of ONE source, delete older ones.
 *
 * Rotation is deliberately per source. Files are named
 * `daily-<date>-<source>.json.enc` (or `.sqlite.enc` for a raw-file source),
 * so a single global "keep 14" would delete five sources' history every night
 * to make room for the sixth. Each source keeps its own 14 dailies
 * independently, which also means a source that fails for a week cannot age
 * out anybody else's backups.
 *
 * Filenames are zero-padded, so a lexical sort is a chronological sort.
 * Anything not matching the pattern — a hand-made snapshot — is never touched.
 */
// Race a promise against a deadline. Used to bound the offsite phase, which on
// 2026-09-22 stalled inside a Google Drive read and killed the run without ever
// reaching its own error handler. Rejects with code OFFSITE_TIMEOUT so the caller
// can tell a timeout apart from an ordinary failure. The timer is always cleared,
// including when the work wins the race, so it never holds the event loop open.
export function withTimeout(work, timeoutMs, code = "OFFSITE_TIMEOUT", message = "offsite phase timed out") {
  let handle;
  const deadline = new Promise((_, reject) => {
    handle = setTimeout(() => {
      const err = new Error(message);
      err.code = code;
      reject(err);
    }, timeoutMs);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(handle));
}

export function rotate(dir, prefix, source, keep, ext = ".json.enc") {
  // `ext` may list several extensions (".json" and the older ".json.enc"), so
  // plain copies and the encrypted copies before 2026-10-02 share one keep-list
  // and the old ones age out normally. Names start with a fixed-width date, so
  // a lexical sort is still a chronological sort.
  const suffixes = (Array.isArray(ext) ? ext : [ext]).map((item) => `-${source}${item}`);
  const files = fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && suffixes.some((suffix) => name.endsWith(suffix)))
    .sort()
    .reverse();
  const doomed = files.slice(keep);
  for (const name of doomed) fs.unlinkSync(path.join(dir, name));
  return { kept: Math.min(files.length, keep), deleted: doomed.length };
}

// ------------------------------------------- retention, pruning, re-reads, locks
//
// Used by the Mac data job (scripts/mac-*.mjs). The church job does not call
// these yet; they live here because they sit on the same ledger and the same
// Drive mount as syncOffsiteOnce.

const DAY_MS = 24 * 60 * 60 * 1000;

function entryTime(entry) {
  const ms = typeof entry.date === "number" ? entry.date : Date.parse(entry.date);
  if (Number.isNaN(ms)) throw new Error(`retention entry ${entry.name} has no usable date`);
  return ms;
}

function newestFirst(a, b) {
  return entryTime(b) - entryTime(a) || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0);
}

/**
 * Pick which snapshots of ONE set (or one month partition) to keep.
 *
 *   { latest: n }             keep the newest n entries (weekly sets, partitions)
 *   { daily: d, weekly: w }   keep the newest entry of each of the newest d
 *                             days, plus the newest entry of each of the w ISO
 *                             weeks before those (nightly sets: 14 + 8)
 *
 * `pinned` names are always kept and do not use up a slot: a static set's seed
 * snapshot is frozen once it is verified and is never pruned (Lane 0 finding
 * 10). Entries are `{ name, date }`; only the entries passed in are ever
 * considered, so names that belong to other jobs cannot be dropped here.
 */
export function selectRetention(entries, { daily = KEEP_DAILY, weekly = KEEP_WEEKLY, latest, pinned = [] } = {}) {
  const pinnedSet = new Set(pinned);
  const sorted = [...entries].sort(newestFirst);
  const keep = new Set(sorted.filter((entry) => pinnedSet.has(entry.name)).map((entry) => entry.name));
  const candidates = sorted.filter((entry) => !pinnedSet.has(entry.name));

  if (latest !== undefined) {
    for (const entry of candidates.slice(0, Math.max(0, latest))) keep.add(entry.name);
  } else {
    const days = new Set();
    let oldestDailyDay;
    for (const entry of candidates) {
      const day = new Date(entryTime(entry)).toISOString().slice(0, 10);
      if (days.has(day)) continue;
      if (days.size >= daily) break;
      days.add(day);
      keep.add(entry.name);
      oldestDailyDay = day;
    }
    const weeks = new Set();
    for (const entry of candidates) {
      const day = new Date(entryTime(entry)).toISOString().slice(0, 10);
      if (oldestDailyDay !== undefined && day >= oldestDailyDay) continue;
      const week = isoWeek(new Date(entryTime(entry)));
      if (weeks.has(week)) continue;
      if (weeks.size >= weekly) break;
      weeks.add(week);
      keep.add(entry.name);
    }
  }

  const keepList = sorted.filter((entry) => keep.has(entry.name));
  const dropList = sorted.filter((entry) => !keep.has(entry.name));
  return { keep: keepList, drop: dropList };
}

/**
 * Delete superseded snapshots from Drive. A file is removed only when:
 *   - ownsName(name) accepts it (never a church file, never an unknown name);
 *   - every name in its group has the same groupKey (one set or partition),
 *     so a grouping mistake can never let one set's copy retire another's;
 *   - at least one newer file is kept in the same group, and EVERY newer kept
 *     file is proven: a ledger row from a genuine read whose size and mtime
 *     still match the file on Drive now (so a copy that changed after its
 *     read proves nothing), AND isUploaded(name) is true;
 *   - and the NEWEST kept file of the group is read from Drive again tonight
 *     and its SHA-256 equals the ledger row (a same-size rewrite with its
 *     mtime put back cannot pass). Re-hashing every newer copy every night
 *     would read gigabytes; the 30-day re-read cycle covers the others.
 * Deleting through the mount moves the file to Drive's trash (30 days).
 * The deleted file's ledger row is removed in the same step.
 *
 * `groups` are selectRetention results: [{ keep: [{name,date}], drop: [...] }].
 */
export function pruneOffsite({
  offsiteDir,
  ledgerPath,
  ownsName,
  groupKey,
  groups,
  isUploaded,
  // Files that must be proven along with each newer kept file (the Mac job
  // passes its manifest), so the last complete pair is never deleted.
  companionsOf = () => [],
  statFile = fs.statSync,
  readFile = fs.readFileSync,
  remove = (file) => fs.rmSync(file, { force: true }),
}) {
  const { ledger, corrupt } = loadLedger(ledgerPath);
  const deleted = [];
  const held = [];
  if (corrupt) return { deleted, held: [{ name: "*", reason: "ledger_unreadable" }] };
  if (typeof groupKey !== "function") throw new Error("pruneOffsite needs a groupKey function");

  const proven = (name) => {
    const row = ledger[name];
    if (!row || typeof row.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(row.sha256)) return "newer_not_verified";
    let stat;
    try {
      stat = statFile(path.join(offsiteDir, name));
    } catch {
      return "newer_missing_on_drive";
    }
    if (!isLedgerRowValid({ row, targetStat: stat, sourceStat: stat, maxAgeMs: Infinity })) return "newer_changed_since_read";
    return uploaded(name) ? null : "newer_not_uploaded";
  };

  const digestCache = new Map();
  const digestMatches = (name) => {
    if (!digestCache.has(name)) {
      let ok = false;
      try {
        ok = fileDigest(path.join(offsiteDir, name), readFile) === ledger[name]?.sha256;
      } catch {
        ok = false;
      }
      digestCache.set(name, ok);
    }
    return digestCache.get(name);
  };

  const uploadCache = new Map();
  const uploaded = (name) => {
    if (!uploadCache.has(name)) {
      let value = false;
      try {
        value = isUploaded(name) === true;
      } catch {
        value = false;
      }
      uploadCache.set(name, value);
    }
    return uploadCache.get(name);
  };

  for (const group of groups) {
    const keys = new Set([...group.keep, ...group.drop].map((entry) => groupKey(entry.name)));
    if (keys.size !== 1 || keys.has(undefined) || keys.has(null) || keys.has("")) {
      for (const doomed of group.drop) held.push({ name: doomed.name, reason: "mixed_group" });
      continue;
    }
    for (const doomed of group.drop) {
      if (!ownsName(doomed.name)) {
        held.push({ name: doomed.name, reason: "not_owned" });
        continue;
      }
      // A Drive file this job never verified (no ledger row) is never touched:
      // it may be a copy still being made, or not ours at all.
      if (!ledger[doomed.name]) {
        held.push({ name: doomed.name, reason: "no_ledger_row" });
        continue;
      }
      const newer = group.keep.filter((entry) => newestFirst(entry, doomed) < 0);
      if (newer.length === 0) {
        held.push({ name: doomed.name, reason: "no_newer_copy" });
        continue;
      }
      const reason = newer.flatMap((entry) => [entry.name, ...companionsOf(entry.name)]).map((name) => proven(name)).find(Boolean);
      if (reason) {
        held.push({ name: doomed.name, reason });
        continue;
      }
      const newest = [...group.keep].sort(newestFirst)[0];
      if (![newest.name, ...companionsOf(newest.name)].every((name) => digestMatches(name))) {
        held.push({ name: doomed.name, reason: "newest_digest_mismatch" });
        continue;
      }
      const target = path.join(offsiteDir, doomed.name);
      try {
        remove(target);
        saveLedgerAtomic(ledgerPath, { [doomed.name]: null });
        deleted.push(doomed.name);
      } catch (error) {
        held.push({ name: doomed.name, reason: error.code ?? "remove_failed" });
      }
    }
  }
  return { deleted, held };
}

/**
 * Re-read Drive copies that no longer have a local twin, so they are still
 * proven readable from the cloud. Oldest verification first; at most maxFiles
 * files and maxBytes bytes a night, except that the first file of a night may
 * be larger than maxBytes on its own (Lane 0 finding 15), so a big file is
 * never starved forever.
 *
 * `evict` drops the File Provider's cached copy first and must return true,
 * so the read genuinely comes from Google, not from the local cache. A file
 * whose eviction is not confirmed is not read at all: it is counted in
 * `notEvicted`, uses none of the night's file or byte allowance, and stays
 * due (so a stuck file turns the 120-day alarm red rather than hiding).
 *
 * A match after a confirmed eviction refreshes the row's verifiedAt (it was a
 * genuine cloud read). A mismatch is reported and the row is left as it was.
 */
export function reverifyOffsiteOnly({
  offsiteDir,
  ledgerPath,
  localDir,
  ownsName,
  maxFiles = DEFAULT_VERIFY_SLICE,
  maxBytes = 2 * 1024 ** 3,
  minAgeMs = THIRTY_DAYS_MS,
  now = Date.now(),
  readFile = fs.readFileSync,
  statFile = fs.statSync,
  fileAttempts = 4,
  fileBackoffMs = 2_000,
  waitSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  evict,
}) {
  const { ledger, corrupt } = loadLedger(ledgerPath);
  const result = { read: 0, bytes: 0, notEvicted: 0, mismatches: [], failures: [], missing: [], due: 0, oldestDays: 0 };
  if (corrupt) {
    result.failures.push({ name: "*", code: "LEDGER_UNREADABLE" });
    return result;
  }

  const minAge = (name) => (typeof minAgeMs === "function" ? minAgeMs(name) : minAgeMs);
  const owned = Object.values(ledger).filter((row) => ownsName(row.name));
  const offsiteOnly = owned.filter((row) => !fs.existsSync(path.join(localDir, row.name)));
  const due = offsiteOnly
    .filter((row) => {
      const verified = Date.parse(row.verifiedAt);
      return Number.isNaN(verified) || now - verified >= minAge(row.name);
    })
    .sort((a, b) => (Date.parse(a.verifiedAt) || 0) - (Date.parse(b.verifiedAt) || 0) || a.name.localeCompare(b.name));
  result.due = due.length;

  const tries = Number.isInteger(fileAttempts) && fileAttempts > 0 ? fileAttempts : 4;
  for (const row of due) {
    if (result.read >= maxFiles) break;
    if (result.read > 0 && result.bytes + row.size > maxBytes) continue;
    const target = path.join(offsiteDir, row.name);
    if (!fs.existsSync(target)) {
      result.missing.push(row.name);
      continue;
    }
    let evicted = false;
    try {
      evicted = evict?.(target) === true;
    } catch {
      evicted = false;
    }
    if (!evicted) {
      result.notEvicted += 1;
      continue;
    }
    let lastError;
    for (let attempt = 1; attempt <= tries; attempt += 1) {
      try {
        const size = statFile(target).size;
        const digest = fileDigest(target, readFile);
        result.read += 1;
        result.bytes += size;
        if (size !== row.size || digest !== row.sha256) {
          result.mismatches.push(row.name);
        } else {
          const targetStat = statFile(target);
          saveLedgerAtomic(ledgerPath, {
            [row.name]: makeLedgerRow({
              ...row,
              mtime: targetStat.mtime,
              mtimeMs: targetStat.mtimeMs,
              verifiedAt: new Date(now).toISOString(),
            }),
          });
          ledger[row.name] = { ...row, verifiedAt: new Date(now).toISOString() };
        }
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        if (!isTransientOffsiteError(error) || attempt === tries) break;
        waitSync(Math.max(0, fileBackoffMs * 2 ** (attempt - 1)));
      }
    }
    if (lastError) result.failures.push({ name: row.name, code: lastError.code ?? lastError.name ?? "Error" });
  }

  let oldest = now;
  for (const row of owned) {
    const verified = Date.parse(ledger[row.name]?.verifiedAt ?? row.verifiedAt);
    if (!Number.isNaN(verified)) oldest = Math.min(oldest, verified);
  }
  result.oldestDays = Math.floor((now - oldest) / DAY_MS);
  return result;
}

/** lockf's exit status when -t expires before the lock is free. */
export const LOCK_BUSY_STATUS = 75;

/**
 * Re-run `script` under the shared kernel lock, waiting at most waitSeconds.
 * Returns { held: true } when already inside the lock (envFlag is "1"),
 * otherwise { status, busy } once the locked child has finished. The caller
 * decides how to report a busy lock (both jobs turn their heartbeat red).
 */
export function runUnderLock({
  lockFile,
  script,
  argv = [],
  envFlag,
  waitSeconds,
  env = process.env,
  run = spawnSync,
}) {
  if (env[envFlag] === "1") return { held: true };
  fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  const result = run(
    "/usr/bin/lockf",
    ["-s", "-k", "-t", String(Math.max(0, Math.floor(waitSeconds))), lockFile, process.execPath, script, ...argv],
    { cwd: process.cwd(), env: { ...env, [envFlag]: "1" }, stdio: "inherit" }
  );
  const status = result.status ?? 1;
  return { held: false, status, busy: status === LOCK_BUSY_STATUS, launchError: result.error ?? null };
}

export const CHILD_RESULT_MARKER = "@@CHILD_RESULT ";

/**
 * Run a Node script in a child process that the parent can really kill.
 * A synchronous Drive read inside the parent cannot be interrupted by a
 * timer (Noticed item 1), but a child process can. The child reports its
 * result as one stdout line `@@CHILD_RESULT <json>`; every other line is
 * passed through to this process's stdout.
 */
export function runNodeChild({ script, args = [], env = process.env, timeoutMs, graceMs = 5_000, wrap = [] }) {
  return new Promise((resolve) => {
    // `wrap` runs the child under another command, for example
    // ["/usr/bin/lockf", "-s", "-k", "-t", "3600", lockFile] so the child holds
    // the shared Drive lock. The child gets its own process group, so the
    // deadline stops the wrapper and the Node script together.
    const [command, ...prefix] = wrap.length ? wrap : [process.execPath];
    const argv = wrap.length ? [...prefix, process.execPath, script, ...args] : [script, ...args];
    const child = spawnChild(command, argv, { env, detached: true, stdio: ["ignore", "pipe", "inherit"] });
    const signalGroup = (name) => {
      try {
        process.kill(-child.pid, name);
      } catch {
        child.kill(name);
      }
    };
    let result;
    let timedOut = false;
    let buffered = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffered += chunk;
      let newline;
      while ((newline = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (line.startsWith(CHILD_RESULT_MARKER)) {
          try {
            result = JSON.parse(line.slice(CHILD_RESULT_MARKER.length));
          } catch {
            result = undefined;
          }
        } else {
          process.stdout.write(`${line}\n`);
        }
      }
    });
    let killTimer;
    const timer = setTimeout(() => {
      timedOut = true;
      signalGroup("SIGTERM");
      killTimer = setTimeout(() => signalGroup("SIGKILL"), graceMs);
    }, timeoutMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (buffered && !buffered.startsWith(CHILD_RESULT_MARKER)) process.stdout.write(buffered);
      resolve({ code, signal, timedOut, result });
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ code: null, signal: null, timedOut, result: undefined, launchFailed: true });
    });
  });
}

/** Print a child result line for runNodeChild. */
export function reportChildResult(value) {
  process.stdout.write(`${CHILD_RESULT_MARKER}${JSON.stringify(value)}\n`);
}

// ------------------------------------------------------------------ heartbeat

export function errorTypeName(err) {
  if (err && typeof err === "object") {
    if (typeof err.name === "string" && err.name.length > 0) return err.name;
    if (typeof err.constructor?.name === "string" && err.constructor.name.length > 0) return err.constructor.name;
  }
  return "Error";
}

/**
 * One line in the shared ledger. Watchman reads this and speaks up if the job
 * stops reporting or reports a failure, which is the whole point of writing it.
 */
export function heartbeat(ok, detail, { job = JOB, target = process.env.CHURCH_BACKUP_HEARTBEAT ?? HEARTBEAT } = {}) {
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.appendFileSync(
      target,
      `${JSON.stringify({
        job,
        ts: new Date().toISOString(),
        ok,
        detail: String(detail).slice(0, 400),
      })}\n`
    );
  } catch {
    /* never let bookkeeping break the backup */
  }
}
