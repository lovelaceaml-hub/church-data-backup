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
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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
  process.env.CHURCH_BACKUP_OFFSITE ?? path.join(OFFSITE_ROOT, "Backups", "church-data");
export const HEARTBEAT = path.join(HOME, "Automation", "heartbeats.jsonl");
export const JOB = "church-data-backup";

export const KEEP_DAILY = 14;
export const KEEP_WEEKLY = 8;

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
export function keychain(service) {
  try {
    return execFileSync("/usr/bin/security", ["find-generic-password", "-a", KEYCHAIN_ACCOUNT, "-s", service, "-w"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

/**
 * The backup passphrase. Generated once and stored in the Keychain on first
 * run, because a backup nobody can decrypt is not a backup — and a passphrase
 * we invent per-run would make every previous file unreadable.
 */
export function passphrase() {
  const fromEnv = process.env.BACKUP_PASSPHRASE?.trim();
  if (fromEnv) return fromEnv;

  const existing = keychain("church-backup-passphrase");
  if (existing) return existing;

  const generated = execFileSync("/usr/bin/openssl", ["rand", "-base64", "32"], {
    encoding: "utf8",
  }).trim();
  execFileSync(
    "/usr/bin/security",
    ["add-generic-password", "-U", "-a", os.userInfo().username, "-s", "church-backup-passphrase", "-w", generated],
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

/** Decrypt a .enc file back to a Buffer. Used by verify and restore. */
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

// ------------------------------------------------------------------ locations

export function ensureBackupDir() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
  // mkdir's mode is masked by umask and is a no-op when the directory already
  // exists, so this chmod is the line that actually enforces 0700.
  fs.chmodSync(BACKUP_DIR, 0o700);
  return BACKUP_DIR;
}

function fileDigest(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function filesMatch(left, right) {
  if (!fs.existsSync(right)) return false;
  if (fs.statSync(left).size !== fs.statSync(right).size) return false;
  return fileDigest(left) === fileDigest(right);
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
  // Default is one try plus three retries, so the last of the three waits
  // (2, 4, 8 seconds) still runs before a file is counted as a failure.
  fileAttempts = Number(process.env.CHURCH_BACKUP_OFFSITE_FILE_ATTEMPTS ?? 4),
  fileBackoffMs = Number(process.env.CHURCH_BACKUP_OFFSITE_FILE_BACKOFF_MS ?? 2_000),
  waitSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  // Injectable so a test can reproduce a busy mount. Production always uses
  // the real copy; a transient Drive error cannot be provoked on demand.
  copyFile = fs.copyFileSync,
} = {}) {
  if (!fs.existsSync(offsiteRoot)) {
    const error = new Error("Google Drive is not mounted or signed in");
    error.code = "DRIVE_UNAVAILABLE";
    throw error;
  }

  fs.mkdirSync(offsiteDir, { recursive: true });
  const files = fs.readdirSync(sourceDir).filter((name) => name.endsWith(".enc")).sort();
  const perFileTries = Number.isInteger(fileAttempts) && fileAttempts > 0 ? fileAttempts : 4;
  let copied = 0;
  let verified = 0;
  let recovered = 0;
  const failures = [];

  for (const name of files) {
    const source = path.join(sourceDir, name);
    const target = path.join(offsiteDir, name);
    let lastError;

    for (let attempt = 1; attempt <= perFileTries; attempt += 1) {
      try {
        if (filesMatch(source, target)) {
          verified += 1;
          if (attempt > 1) recovered += 1;
          lastError = undefined;
          break;
        }

        const temp = `${target}.tmp-${process.pid}`;
        try {
          copyFile(source, temp);
          fs.chmodSync(temp, 0o600);
          if (!filesMatch(source, temp)) throw new Error(`verification failed for ${name}`);
          fs.renameSync(temp, target);
          copied += 1;
          if (attempt > 1) recovered += 1;
        } finally {
          fs.rmSync(temp, { force: true });
        }
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        // A damaged file or a wrong digest will not fix itself, so only a
        // busy-mount error earns another attempt.
        if (!isTransientOffsiteError(error) || attempt === perFileTries) break;
        // Doubling backoff: with the 2-second default the waits land on
        // 2, 4, 8 seconds for the three retries.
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

  // A file that exhausted its per-file retries can still have landed on
  // Drive by the time the whole sync finishes (a slow File Provider mount
  // materializing minutes late, or catching up while later files were
  // syncing). Re-check each failure once, after the loop, instead of
  // retrying it again immediately: a match here means the file is actually
  // fine and should not be reported as a failure.
  for (let index = failures.length - 1; index >= 0; index -= 1) {
    const failure = failures[index];
    const source = path.join(sourceDir, failure.name);
    const target = path.join(offsiteDir, failure.name);
    if (filesMatch(source, target)) {
      failures.splice(index, 1);
      verified += 1;
    }
  }

  if (failures.length) {
    const error = new Error(
      `${failures.length} encrypted file(s) failed: ${failures.slice(0, 3).map((item) => `${item.name} (${item.code})`).join(", ")}`
    );
    error.code = "OFFSITE_FILE_FAILURE";
    error.partial = {
      copied, verified, recovered, total: files.length,
      failed: failures.length,
      transient: failures.filter((item) => item.transient).length,
    };
    throw error;
  }

  return { copied, verified, recovered, total: files.length };
}

/** Retry the complete offsite sync and return a heartbeat-safe result. */
export async function syncOffsite({
  sourceDir = BACKUP_DIR,
  offsiteRoot = OFFSITE_ROOT,
  offsiteDir = OFFSITE_DIR,
  attempts = Number(process.env.CHURCH_BACKUP_OFFSITE_ATTEMPTS ?? 3),
  delayMs = Number(process.env.CHURCH_BACKUP_OFFSITE_RETRY_MS ?? 20_000),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const tries = Number.isInteger(attempts) && attempts > 0 ? attempts : 3;
  let lastError;

  for (let attempt = 1; attempt <= tries; attempt += 1) {
    try {
      const result = syncOffsiteOnce({ sourceDir, offsiteRoot, offsiteDir });
      return { ok: true, attempts: attempt, ...result };
    } catch (error) {
      lastError = error;
      if (attempt < tries) await sleep(Math.max(0, delayMs));
    }
  }

  return {
    ok: false,
    attempts: tries,
    ...(lastError?.partial ?? {}),
    error: `${lastError?.code ?? lastError?.name ?? "Error"}: ${String(lastError?.message ?? "offsite sync failed").slice(0, 160)}`,
  };
}

/** Promote Sunday's daily files independently so one failure cannot block sync. */
export function promoteWeeklyCopies(dir, date, week) {
  const files = fs.readdirSync(dir).filter((name) => name.startsWith(`daily-${date}-`) && name.endsWith(".enc"));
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
export function rotate(dir, prefix, source, keep, ext = ".json.enc") {
  const suffix = `-${source}${ext}`;
  const files = fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && name.endsWith(suffix))
    .sort()
    .reverse();
  const doomed = files.slice(keep);
  for (const name of doomed) fs.unlinkSync(path.join(dir, name));
  return { kept: Math.min(files.length, keep), deleted: doomed.length };
}

// ------------------------------------------------------------------ heartbeat

/**
 * One line in the shared ledger. Watchman reads this and speaks up if the job
 * stops reporting or reports a failure, which is the whole point of writing it.
 */
export function heartbeat(ok, detail) {
  try {
    fs.mkdirSync(path.dirname(HEARTBEAT), { recursive: true });
    fs.appendFileSync(
      HEARTBEAT,
      `${JSON.stringify({
        job: JOB,
        ts: new Date().toISOString(),
        ok,
        detail: String(detail).slice(0, 400),
      })}\n`
    );
  } catch {
    /* never let bookkeeping break the backup */
  }
}
