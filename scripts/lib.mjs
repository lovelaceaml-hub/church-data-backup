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
  process.env.CHURCH_BACKUP_OFFSITE ?? path.join(OFFSITE_ROOT, "Automation", "Backups", "church-data");
export const DEFAULT_OFFSITE_LEDGER = path.join(BACKUP_DIR, ".offsite-verified.json");
export const OFFSITE_LEDGER =
  process.env.CHURCH_BACKUP_VERIFIED_LEDGER ?? DEFAULT_OFFSITE_LEDGER;
export const HEARTBEAT =
  process.env.CHURCH_BACKUP_HEARTBEAT ?? path.join(HOME, "Automation", "heartbeats.jsonl");
export const JOB = "church-data-backup";

export const KEEP_DAILY = 14;
export const KEEP_WEEKLY = 8;

export function makeLedgerRow({ name, size, sha256, mtime, mtimeMs, verifiedAt }) {
  const row = {
    name,
    size: Number(size),
    sha256,
    mtime: typeof mtime === "string" ? mtime : new Date(mtime).toISOString(),
    mtimeMs: mtimeMs !== undefined ? Number(mtimeMs) : new Date(mtime).getTime(),
    verifiedAt: typeof verifiedAt === "string" ? verifiedAt : new Date(verifiedAt).toISOString(),
  };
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

export function fileDigest(filePath, readFile = fs.readFileSync) {
  return createHash("sha256").update(readFile(filePath)).digest("hex");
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

  const files = fs.readdirSync(sourceDir).filter((name) => name.endsWith(".enc")).sort();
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
export function heartbeat(ok, detail) {
  try {
    const target = process.env.CHURCH_BACKUP_HEARTBEAT ?? HEARTBEAT;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.appendFileSync(
      target,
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
