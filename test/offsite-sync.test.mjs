import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// Must come before the lib.mjs import; see test/_isolate.mjs for why.
import { TEST_ROOT as _TEST_ROOT } from "./_isolate.mjs";

import {
  BACKUP_DIR as LIB_BACKUP_DIR,
  OFFSITE_DIR as LIB_OFFSITE_DIR,
  OFFSITE_LEDGER as LIB_OFFSITE_LEDGER,
  canRotateBackups,
  errorTypeName,
  fileDigest,
  loadLedger,
  makeLedgerRow,
  promoteWeeklyCopies,
  rotate,
  saveLedgerAtomic,
  syncOffsite,
  syncOffsiteOnce,
  withTimeout,
} from "../scripts/lib.mjs";

for (const [name, value] of [
  ["BACKUP_DIR", LIB_BACKUP_DIR],
  ["OFFSITE_DIR", LIB_OFFSITE_DIR],
  ["OFFSITE_LEDGER", LIB_OFFSITE_LEDGER],
]) {
  if (!path.resolve(value).startsWith(path.resolve(_TEST_ROOT))) {
    throw new Error(
      `REFUSING TO RUN: ${name} resolves to ${value}, outside the test root ${_TEST_ROOT}. ` +
        "This suite must never touch the real church backup directory, the real Drive mirror, or the real ledger."
    );
  }
}
import {
  createReceipt,
  isCompleteVerifiedRun,
  validateReceipt,
  RECEIPT_VERSION,
} from "../scripts/receipt.mjs";

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "church-offsite-test-"));
  const sourceDir = path.join(root, "local");
  const offsiteRoot = path.join(root, "drive");
  const offsiteDir = path.join(offsiteRoot, "Backups", "church-data");
  fs.mkdirSync(sourceDir);
  return { root, sourceDir, offsiteRoot, offsiteDir };
}

test("an unavailable Drive is retried and returned as a failure", async () => {
  const f = fixture();
  let sleeps = 0;
  const result = await syncOffsite({
    ...f,
    attempts: 3,
    delayMs: 0,
    sleep: async () => { sleeps += 1; },
  });
  assert.equal(result.ok, false);
  assert.equal(result.attempts, 3);
  assert.equal(sleeps, 2);
  assert.match(result.error, /DRIVE_UNAVAILABLE/);
});

test("a Drive that returns during retry is caught up in the same run", async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.sourceDir, "daily-a.json.enc"), "alpha");
  let sleeps = 0;
  const result = await syncOffsite({
    ...f,
    attempts: 3,
    delayMs: 0,
    sleep: async () => {
      sleeps += 1;
      fs.mkdirSync(f.offsiteRoot, { recursive: true });
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
  assert.equal(sleeps, 1);
  assert.equal(fs.readFileSync(path.join(f.offsiteDir, "daily-a.json.enc"), "utf8"), "alpha");
});

test("a recovered Drive catches up every retained encrypted file", async () => {
  const f = fixture();
  fs.mkdirSync(f.offsiteRoot);
  fs.writeFileSync(path.join(f.sourceDir, "daily-a.json.enc"), "alpha");
  fs.writeFileSync(path.join(f.sourceDir, "daily-b.sqlite.enc"), "beta");
  fs.writeFileSync(path.join(f.sourceDir, "ignore.txt"), "plaintext must not leave");

  const result = await syncOffsite({ ...f, attempts: 1, delayMs: 0 });
  assert.equal(result.ok, true);
  assert.equal(result.copied, 2);
  assert.equal(fs.readFileSync(path.join(f.offsiteDir, "daily-a.json.enc"), "utf8"), "alpha");
  assert.equal(fs.existsSync(path.join(f.offsiteDir, "ignore.txt")), false);
});

test("a damaged or stale offsite copy is replaced and verified", async () => {
  const f = fixture();
  fs.mkdirSync(f.offsiteDir, { recursive: true });
  const name = "daily-a.json.enc";
  fs.writeFileSync(path.join(f.sourceDir, name), "correct encrypted bytes");
  fs.writeFileSync(path.join(f.offsiteDir, name), "wrong encrypted bytes");

  const result = await syncOffsite({ ...f, attempts: 1, delayMs: 0 });
  assert.equal(result.ok, true);
  assert.equal(result.copied, 1);
  assert.equal(fs.readFileSync(path.join(f.offsiteDir, name), "utf8"), "correct encrypted bytes");
});

test("matching copies are verified without needless rewriting", async () => {
  const f = fixture();
  fs.mkdirSync(f.offsiteDir, { recursive: true });
  const name = "daily-a.json.enc";
  fs.writeFileSync(path.join(f.sourceDir, name), "same encrypted bytes");
  fs.copyFileSync(path.join(f.sourceDir, name), path.join(f.offsiteDir, name));

  const result = await syncOffsite({ ...f, attempts: 1, delayMs: 0 });
  assert.equal(result.ok, true);
  assert.equal(result.copied, 0);
  assert.equal(result.verified, 1);
});

test("one bad retained file does not block later encrypted files", async () => {
  const f = fixture();
  fs.mkdirSync(f.offsiteRoot);
  for (const name of ["daily-a.json.enc", "daily-b.json.enc", "daily-c.json.enc"]) {
    fs.writeFileSync(path.join(f.sourceDir, name), name);
  }
  fs.mkdirSync(path.join(f.offsiteDir, "daily-b.json.enc"), { recursive: true });

  const result = await syncOffsite({ ...f, attempts: 2, delayMs: 0, sleep: async () => {} });
  assert.equal(result.ok, false);
  assert.equal(result.failed, 1);
  assert.equal(fs.readFileSync(path.join(f.offsiteDir, "daily-a.json.enc"), "utf8"), "daily-a.json.enc");
  assert.equal(fs.readFileSync(path.join(f.offsiteDir, "daily-c.json.enc"), "utf8"), "daily-c.json.enc");
});

test("one weekly promotion failure does not block other weekly copies", () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.sourceDir, "daily-2026-08-10-a.json.enc"), "a");
  fs.writeFileSync(path.join(f.sourceDir, "daily-2026-08-10-b.json.enc"), "b");
  fs.mkdirSync(path.join(f.sourceDir, "weekly-2026-W33-a.json.enc"));

  const result = promoteWeeklyCopies(f.sourceDir, "2026-08-10", "2026-W33");
  assert.equal(result.failures.length, 1);
  assert.equal(fs.readFileSync(path.join(f.sourceDir, "weekly-2026-W33-b.json.enc"), "utf8"), "b");
});

test("a busy Drive mount is retried per file and recovers without failing the run", () => {
  const f = fixture();
  fs.mkdirSync(f.offsiteRoot);
  fs.writeFileSync(path.join(f.sourceDir, "daily-a.json.enc"), "daily-a.json.enc");

  // Reproduces the 2026-08-31 fault: the File Provider mount reports macOS
  // errno 11 twice while it materializes, then serves the file normally.
  let calls = 0;
  const copyFile = (source, target) => {
    calls += 1;
    if (calls <= 2) {
      const error = new Error("copyfile failed");
      error.code = "Unknown system error -11";
      throw error;
    }
    fs.copyFileSync(source, target);
  };

  const waits = [];
  const result = syncOffsiteOnce({
    ...f, copyFile, fileBackoffMs: 5, waitSync: (ms) => waits.push(ms),
  });

  assert.equal(calls, 3, "the copy is attempted until it succeeds");
  assert.deepEqual(waits, [5, 10], "backoff grows between attempts");
  assert.equal(result.copied, 1);
  assert.equal(result.recovered, 1, "the recovery is counted, not hidden");
  assert.equal(fs.readFileSync(path.join(f.offsiteDir, "daily-a.json.enc"), "utf8"), "daily-a.json.enc");
});

test("a permanent copy error fails immediately without burning retries", () => {
  const f = fixture();
  fs.mkdirSync(f.offsiteRoot);
  fs.writeFileSync(path.join(f.sourceDir, "daily-a.json.enc"), "daily-a.json.enc");

  let calls = 0;
  const copyFile = () => {
    calls += 1;
    const error = new Error("permission denied");
    error.code = "EACCES";
    throw error;
  };

  assert.throws(
    () => syncOffsiteOnce({ ...f, copyFile, waitSync: () => {} }),
    (error) => error.code === "OFFSITE_FILE_FAILURE" && error.partial.transient === 0
  );
  assert.equal(calls, 1, "a non-transient error is not retried");
});

test("a missing Drive mount still fails hard and is never treated as transient", () => {
  const f = fixture();
  // offsiteRoot deliberately not created.
  assert.throws(
    () => syncOffsiteOnce({ ...f, waitSync: () => {} }),
    (error) => error.code === "DRIVE_UNAVAILABLE"
  );
});

test("a simulated placeholder whose read throws Unknown system error -11, with a matching ledger row, passes", () => {
  const f = fixture();
  fs.mkdirSync(f.offsiteDir, { recursive: true });
  const name = "daily-a.json.enc";
  const content = "synthetic-encrypted-payload-alpha";
  const sourcePath = path.join(f.sourceDir, name);
  const targetPath = path.join(f.offsiteDir, name);
  const ledgerPath = path.join(f.sourceDir, ".offsite-verified.json");

  fs.writeFileSync(sourcePath, content);
  fs.writeFileSync(targetPath, content);
  const targetStat = fs.statSync(targetPath);

  saveLedgerAtomic(ledgerPath, {
    [name]: makeLedgerRow({
      name,
      size: targetStat.size,
      sha256: fileDigest(sourcePath),
      mtime: targetStat.mtime,
      mtimeMs: targetStat.mtimeMs,
      verifiedAt: new Date().toISOString(),
    }),
  });

  const readFile = (filePath) => {
    if (filePath === targetPath) {
      const error = new Error("Resource deadlock avoided");
      error.code = "Unknown system error -11";
      throw error;
    }
    return fs.readFileSync(filePath);
  };

  const result = syncOffsiteOnce({
    ...f,
    ledgerPath,
    readFile,
    waitSync: () => {},
  });

  assert.equal(result.verified, 1);
  assert.equal(result.copied, 0);
});

test("the same file with a changed size fails", () => {
  const f = fixture();
  fs.mkdirSync(f.offsiteDir, { recursive: true });
  const name = "daily-a.json.enc";
  const content = "synthetic-encrypted-payload-alpha";
  const sourcePath = path.join(f.sourceDir, name);
  const targetPath = path.join(f.offsiteDir, name);
  const ledgerPath = path.join(f.sourceDir, ".offsite-verified.json");

  fs.writeFileSync(sourcePath, content);
  fs.writeFileSync(targetPath, content);
  const targetStat = fs.statSync(targetPath);

  saveLedgerAtomic(ledgerPath, {
    [name]: makeLedgerRow({
      name,
      size: targetStat.size + 15,
      sha256: fileDigest(sourcePath),
      mtime: targetStat.mtime,
      mtimeMs: targetStat.mtimeMs,
      verifiedAt: new Date().toISOString(),
    }),
  });

  const readFile = (filePath) => {
    if (filePath === targetPath) {
      const error = new Error("Resource deadlock avoided");
      error.code = "Unknown system error -11";
      throw error;
    }
    return fs.readFileSync(filePath);
  };

  assert.throws(
    () => syncOffsiteOnce({
      ...f,
      ledgerPath,
      readFile,
      waitSync: () => {},
    }),
    (error) => error.code === "OFFSITE_FILE_FAILURE" && error.partial.failed === 1
  );
});

test("an unreadable file with no ledger row fails", () => {
  const f = fixture();
  fs.mkdirSync(f.offsiteDir, { recursive: true });
  const name = "daily-a.json.enc";
  const content = "synthetic-encrypted-payload-alpha";
  const sourcePath = path.join(f.sourceDir, name);
  const targetPath = path.join(f.offsiteDir, name);
  const ledgerPath = path.join(f.sourceDir, ".offsite-verified.json");

  fs.writeFileSync(sourcePath, content);
  fs.writeFileSync(targetPath, content);

  const readFile = (filePath) => {
    if (filePath === targetPath) {
      const error = new Error("Resource deadlock avoided");
      error.code = "Unknown system error -11";
      throw error;
    }
    return fs.readFileSync(filePath);
  };

  assert.throws(
    () => syncOffsiteOnce({
      ...f,
      ledgerPath,
      readFile,
      waitSync: () => {},
    }),
    (error) => error.code === "OFFSITE_FILE_FAILURE" && error.partial.failed === 1
  );
});

test("--deep-verify re-reads a file that the ledger would otherwise have skipped", () => {
  const f = fixture();
  fs.mkdirSync(f.offsiteDir, { recursive: true });
  const name = "daily-a.json.enc";
  const content = "synthetic-encrypted-payload-alpha";
  const sourcePath = path.join(f.sourceDir, name);
  const targetPath = path.join(f.offsiteDir, name);
  const ledgerPath = path.join(f.sourceDir, ".offsite-verified.json");

  fs.writeFileSync(sourcePath, content);
  fs.writeFileSync(targetPath, content);
  const targetStat = fs.statSync(targetPath);

  saveLedgerAtomic(ledgerPath, {
    [name]: makeLedgerRow({
      name,
      size: targetStat.size,
      sha256: fileDigest(sourcePath),
      mtime: targetStat.mtime,
      mtimeMs: targetStat.mtimeMs,
      verifiedAt: new Date().toISOString(),
    }),
  });

  const readPaths = [];
  const trackingReadFile = (filePath) => {
    readPaths.push(filePath);
    return fs.readFileSync(filePath);
  };

  const skippedRun = syncOffsiteOnce({
    ...f,
    ledgerPath,
    deepVerify: false,
    readFile: trackingReadFile,
    waitSync: () => {},
  });
  assert.equal(skippedRun.verified, 1);
  assert.equal(readPaths.includes(targetPath), false, "normal run skips reading Drive copy");

  readPaths.length = 0;

  const deepRun = syncOffsiteOnce({
    ...f,
    ledgerPath,
    deepVerify: true,
    readFile: trackingReadFile,
    waitSync: () => {},
  });
  assert.equal(deepRun.verified, 1);
  assert.equal(readPaths.includes(targetPath), true, "deep-verify re-reads the Drive copy");
});

test("a Drive file recorded without a read-back never appears in the ledger", () => {
  const f = fixture();
  fs.mkdirSync(f.offsiteDir, { recursive: true });
  const name = "daily-a.json.enc";
  const content = "synthetic-encrypted-payload-alpha";
  const sourcePath = path.join(f.sourceDir, name);
  const targetPath = path.join(f.offsiteDir, name);
  const ledgerPath = path.join(f.sourceDir, ".offsite-verified.json");

  fs.writeFileSync(sourcePath, content);
  fs.writeFileSync(targetPath, content);

  const readFile = (filePath) => {
    if (filePath === targetPath) {
      const error = new Error("Resource deadlock avoided");
      error.code = "Unknown system error -11";
      throw error;
    }
    return fs.readFileSync(filePath);
  };

  try {
    syncOffsiteOnce({
      ...f,
      ledgerPath,
      readFile,
      waitSync: () => {},
    });
  } catch {
    // Expected to fail because Drive file cannot be read
  }

  const { ledger } = loadLedger(ledgerPath);
  assert.equal(ledger[name], undefined, "unverified Drive file never enters ledger");
});

test("a truncated or unparseable ledger file makes the run re-read everything and still succeeds", () => {
  const f = fixture();
  fs.mkdirSync(f.offsiteDir, { recursive: true });
  const name = "daily-a.json.enc";
  const content = "synthetic-encrypted-payload-alpha";
  const sourcePath = path.join(f.sourceDir, name);
  const targetPath = path.join(f.offsiteDir, name);
  const ledgerPath = path.join(f.sourceDir, ".offsite-verified.json");

  fs.writeFileSync(sourcePath, content);
  fs.writeFileSync(targetPath, content);

  // Write a truncated, unparseable JSON file
  fs.writeFileSync(ledgerPath, '{"daily-a.json.enc": { "size": 123, "sha');

  const readPaths = [];
  const trackingReadFile = (filePath) => {
    readPaths.push(filePath);
    return fs.readFileSync(filePath);
  };

  const result = syncOffsiteOnce({
    ...f,
    ledgerPath,
    readFile: trackingReadFile,
    waitSync: () => {},
  });

  assert.equal(result.verified, 1);
  assert.equal(result.ledgerCorrupt, true);
  assert.ok(readPaths.includes(targetPath), "all files were re-read due to corrupt ledger");

  const { ledger, corrupt } = loadLedger(ledgerPath);
  assert.equal(corrupt, false);
  assert.ok(ledger[name]);
  assert.equal(ledger[name].size, fs.statSync(targetPath).size);
});

test("a ledger row older than 30 days forces a re-read", () => {
  const f = fixture();
  fs.mkdirSync(f.offsiteDir, { recursive: true });
  const name = "daily-a.json.enc";
  const content = "synthetic-encrypted-payload-alpha";
  const sourcePath = path.join(f.sourceDir, name);
  const targetPath = path.join(f.offsiteDir, name);
  const ledgerPath = path.join(f.sourceDir, ".offsite-verified.json");

  fs.writeFileSync(sourcePath, content);
  fs.writeFileSync(targetPath, content);
  const targetStat = fs.statSync(targetPath);

  const staleDate = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
  saveLedgerAtomic(ledgerPath, {
    [name]: makeLedgerRow({
      name,
      size: targetStat.size,
      sha256: fileDigest(sourcePath),
      mtime: targetStat.mtime,
      mtimeMs: targetStat.mtimeMs,
      verifiedAt: staleDate,
    }),
  });

  const failingReadFile = (filePath) => {
    if (filePath === targetPath) {
      const error = new Error("Resource deadlock avoided");
      error.code = "Unknown system error -11";
      throw error;
    }
    return fs.readFileSync(filePath);
  };

  assert.throws(
    () => syncOffsiteOnce({
      ...f,
      ledgerPath,
      readFile: failingReadFile,
      waitSync: () => {},
    }),
    (error) => error.code === "OFFSITE_FILE_FAILURE"
  );

  const readPaths = [];
  const trackingReadFile = (filePath) => {
    readPaths.push(filePath);
    return fs.readFileSync(filePath);
  };

  const result = syncOffsiteOnce({
    ...f,
    ledgerPath,
    readFile: trackingReadFile,
    waitSync: () => {},
  });

  assert.equal(result.verified, 1);
  assert.ok(readPaths.includes(targetPath), "Drive file was re-read");

  const { ledger } = loadLedger(ledgerPath);
  const ageMs = Date.now() - new Date(ledger[name].verifiedAt).getTime();
  assert.ok(ageMs < 10_000, "verifiedAt was refreshed to recent time");
});

test("atomic ledger updates merge concurrent rows without data loss", () => {
  const f = fixture();
  const ledgerPath = path.join(f.sourceDir, ".offsite-verified.json");

  saveLedgerAtomic(ledgerPath, {
    "file-1.enc": makeLedgerRow({
      name: "file-1.enc",
      size: 100,
      sha256: "hash1",
      mtime: new Date().toISOString(),
      verifiedAt: new Date().toISOString(),
    }),
  });

  saveLedgerAtomic(ledgerPath, {
    "file-2.enc": makeLedgerRow({
      name: "file-2.enc",
      size: 200,
      sha256: "hash2",
      mtime: new Date().toISOString(),
      verifiedAt: new Date().toISOString(),
    }),
  });

  saveLedgerAtomic(ledgerPath, {
    "file-3.enc": makeLedgerRow({
      name: "file-3.enc",
      size: 300,
      sha256: "hash3",
      mtime: new Date().toISOString(),
      verifiedAt: new Date().toISOString(),
    }),
  });

  const { ledger } = loadLedger(ledgerPath);
  assert.ok(ledger["file-1.enc"]);
  assert.ok(ledger["file-2.enc"]);
  assert.ok(ledger["file-3.enc"]);
});

test("a row is never written for a destination file that was not read", () => {
  const f = fixture();
  fs.mkdirSync(f.offsiteDir, { recursive: true });
  const file1 = "daily-1.json.enc";
  const file2 = "daily-2.json.enc";
  fs.writeFileSync(path.join(f.sourceDir, file1), "payload-one");
  fs.writeFileSync(path.join(f.offsiteDir, file1), "payload-one");
  fs.writeFileSync(path.join(f.sourceDir, file2), "payload-two");
  fs.writeFileSync(path.join(f.offsiteDir, file2), "payload-two");
  const ledgerPath = path.join(f.sourceDir, ".offsite-verified.json");

  // Run with slice: 1. Exactly 1 file should be read; file2 is not read.
  const result = syncOffsiteOnce({
    ...f,
    ledgerPath,
    slice: 1,
    waitSync: () => {},
  });

  assert.equal(result.verifiedByRead, 1);
  assert.equal(result.pending, 1);

  const { ledger } = loadLedger(ledgerPath);
  // Exactly one file has a ledger row, the unread file does not
  const rows = Object.keys(ledger);
  assert.equal(rows.length, 1);
  assert.equal(ledger[file1] !== undefined, true);
  assert.equal(ledger[file2], undefined);
});

test("the slice cap is respected: with 50 files needing a read and a slice of 12, exactly 12 are read in one run", () => {
  const f = fixture();
  fs.mkdirSync(f.offsiteDir, { recursive: true });
  const ledgerPath = path.join(f.sourceDir, ".offsite-verified.json");

  for (let i = 0; i < 50; i += 1) {
    const name = `daily-file-${String(i).padStart(3, "0")}.json.enc`;
    fs.writeFileSync(path.join(f.sourceDir, name), `content-${i}`);
    fs.writeFileSync(path.join(f.offsiteDir, name), `content-${i}`);
  }

  const readPaths = [];
  const trackingReadFile = (filePath) => {
    if (filePath.startsWith(f.offsiteDir)) {
      readPaths.push(filePath);
    }
    return fs.readFileSync(filePath);
  };

  const result = syncOffsiteOnce({
    ...f,
    ledgerPath,
    slice: 12,
    readFile: trackingReadFile,
    waitSync: () => {},
  });

  assert.equal(result.total, 50);
  assert.equal(result.verifiedByRead, 12);
  assert.equal(result.pending, 38);
  assert.equal(readPaths.length, 12);

  const { ledger } = loadLedger(ledgerPath);
  assert.equal(Object.keys(ledger).length, 12);
});

test("oldest verifiedAt goes first", () => {
  const f = fixture();
  fs.mkdirSync(f.offsiteDir, { recursive: true });
  const ledgerPath = path.join(f.sourceDir, ".offsite-verified.json");

  // Create 3 files that are already on Drive with matching sizes
  const files = [
    { name: "daily-mid.json.enc", ageDays: 35 },
    { name: "daily-oldest.json.enc", ageDays: 45 },
    { name: "daily-recent.json.enc", ageDays: 32 },
  ];

  const initialRows = {};
  for (const { name, ageDays } of files) {
    const src = path.join(f.sourceDir, name);
    const dst = path.join(f.offsiteDir, name);
    fs.writeFileSync(src, `data-${name}`);
    fs.writeFileSync(dst, `data-${name}`);
    const st = fs.statSync(dst);
    initialRows[name] = makeLedgerRow({
      name,
      size: st.size,
      sha256: fileDigest(src),
      mtime: st.mtime,
      mtimeMs: st.mtimeMs,
      verifiedAt: new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000).toISOString(),
    });
  }
  saveLedgerAtomic(ledgerPath, initialRows);

  const readPaths = [];
  const trackingReadFile = (filePath) => {
    if (filePath.startsWith(f.offsiteDir)) {
      readPaths.push(path.basename(filePath));
    }
    return fs.readFileSync(filePath);
  };

  // Run with slice: 1. The file with oldest verifiedAt (daily-oldest.json.enc, 45 days old) must be read first
  const result = syncOffsiteOnce({
    ...f,
    ledgerPath,
    slice: 1,
    readFile: trackingReadFile,
    waitSync: () => {},
  });

  assert.equal(result.verifiedByRead, 1);
  assert.equal(result.expired, 2);
  assert.deepEqual(readPaths, ["daily-oldest.json.enc"]);

  // Also verify that a file with no ledger row at all is prioritized before expired rows
  const unreadName = "daily-never-read.json.enc";
  fs.writeFileSync(path.join(f.sourceDir, unreadName), "data-unread");
  fs.writeFileSync(path.join(f.offsiteDir, unreadName), "data-unread");

  readPaths.length = 0;
  const result2 = syncOffsiteOnce({
    ...f,
    ledgerPath,
    slice: 1,
    readFile: trackingReadFile,
    waitSync: () => {},
  });

  assert.equal(result2.verifiedByRead, 1);
  assert.deepEqual(readPaths, ["daily-never-read.json.enc"]);
});

test("rotation does not run while any file is pending", () => {
  // Test canRotateBackups guard function
  assert.equal(canRotateBackups({ ok: true, pending: 1, expired: 0 }), false);
  assert.equal(canRotateBackups({ ok: true, pending: 5, expired: 0 }), false);

  // Test full rotate behavior when rotation is guarded
  const f = fixture();
  // Create 15 daily backups for firestore project lv-zion-duties
  for (let i = 1; i <= 15; i += 1) {
    const day = String(i).padStart(2, "0");
    fs.writeFileSync(path.join(f.sourceDir, `daily-2026-09-${day}-lv-zion-duties.json.enc`), `backup-${i}`);
  }

  // If pending > 0, rotation guard must prevent any deletion
  const offsiteResult = { ok: true, pending: 1, expired: 0, total: 15 };
  if (canRotateBackups(offsiteResult)) {
    rotate(f.sourceDir, "daily-", "lv-zion-duties", 14);
  }

  const remaining = fs.readdirSync(f.sourceDir).filter((n) => n.endsWith(".enc"));
  assert.equal(remaining.length, 15, "all 15 backups kept because rotation is paused when pending > 0");

  // When pending is 0 and expired is 0, rotation proceeds
  const caughtUpResult = { ok: true, pending: 0, expired: 0, total: 15 };
  if (canRotateBackups(caughtUpResult)) {
    rotate(f.sourceDir, "daily-", "lv-zion-duties", 14);
  }
  const afterRotation = fs.readdirSync(f.sourceDir).filter((n) => n.endsWith(".enc"));
  assert.equal(afterRotation.length, 14, "oldest backup pruned once offsite is caught up");
});

test("rotation does not run while any row is older than 30 days", () => {
  assert.equal(canRotateBackups({ ok: true, pending: 0, expired: 1 }), false);
  assert.equal(canRotateBackups({ ok: true, pending: 0, expired: 12 }), false);
  assert.equal(canRotateBackups({ ok: true, pending: 0, expired: 0 }), true);
  assert.equal(canRotateBackups({ ok: false, pending: 0, expired: 0 }), false);

  const f = fixture();
  for (let i = 1; i <= 15; i += 1) {
    const day = String(i).padStart(2, "0");
    fs.writeFileSync(path.join(f.sourceDir, `daily-2026-09-${day}-lv-zion-duties.json.enc`), `backup-${i}`);
  }

  const expiredOffsite = { ok: true, pending: 0, expired: 2, total: 15 };
  if (canRotateBackups(expiredOffsite)) {
    rotate(f.sourceDir, "daily-", "lv-zion-duties", 14);
  }

  const remaining = fs.readdirSync(f.sourceDir).filter((n) => n.endsWith(".enc"));
  assert.equal(remaining.length, 15, "rotation kept paused when files have expired verification");
});

test("a ledger row whose destination file is gone forces a re-copy", () => {
  const f = fixture();
  fs.mkdirSync(f.offsiteDir, { recursive: true });
  const name = "daily-vanished.json.enc";
  const sourcePath = path.join(f.sourceDir, name);
  const targetPath = path.join(f.offsiteDir, name);
  const ledgerPath = path.join(f.sourceDir, ".offsite-verified.json");

  fs.writeFileSync(sourcePath, "important-backup-payload");
  // Target does not exist on Drive (e.g. accidentally deleted or evicted)
  assert.equal(fs.existsSync(targetPath), false);

  // But ledger has a row claiming it exists
  saveLedgerAtomic(ledgerPath, {
    [name]: makeLedgerRow({
      name,
      size: fs.statSync(sourcePath).size,
      sha256: fileDigest(sourcePath),
      mtime: new Date().toISOString(),
      verifiedAt: new Date().toISOString(),
    }),
  });

  const result = syncOffsiteOnce({
    ...f,
    ledgerPath,
    waitSync: () => {},
  });

  assert.equal(result.copied, 1, "missing destination file forced a re-copy");
  assert.equal(fs.existsSync(targetPath), true, "target file was restored on Drive");
  assert.equal(fs.readFileSync(targetPath, "utf8"), "important-backup-payload");

  const { ledger } = loadLedger(ledgerPath);
  assert.ok(ledger[name]);
  assert.equal(ledger[name].sha256, fileDigest(sourcePath));
});

test("no receipt is emitted while any offsite file is still unread", () => {
  // This replaced a test that asserted the receipt carries verifiedByRead,
  // verifiedByLedger and pending. Those fields shipped as receipt version 2,
  // and the first launchd run after the bump proved the endpoint rejects
  // version 2 with http_400 on every POST. The endpoint is outside this
  // repository, so the wire format went back to the two-key version 1 shape it
  // already accepts, and the honesty the counts were meant to provide now comes
  // from two places instead: `verified` is computed truthfully, and no receipt
  // is created at all while anything is pending, because a version 1 receipt
  // can only say verified true.
  assert.equal(
    isCompleteVerifiedRun({
      sourceBackup: { source: "supabase-preaching" },
      allSourcesComplete: true,
      offsite: { ok: true, total: 50, pending: 38 },
    }),
    false,
    "a run with unread offsite files must not produce a receipt"
  );

  assert.equal(
    isCompleteVerifiedRun({
      sourceBackup: { source: "supabase-preaching" },
      allSourcesComplete: true,
      offsite: { ok: true, total: 50, pending: 0 },
    }),
    true,
    "a run with nothing pending may produce a receipt"
  );
});

test("an emitted receipt keeps the version 1 wire shape the endpoint accepts", () => {
  const f = fixture();
  const encryptedPath = path.join(f.sourceDir, "daily-supabase-preaching.json.enc");
  fs.writeFileSync(encryptedPath, Buffer.from("preaching-enc-bytes"));

  const receipt = createReceipt({
    runId: "run-test-complete-1",
    completedAt: "2026-09-22T12:00:00.000Z",
    snapshot: { tables: 10, rows: 100, skipped: 0 },
    sourceBackup: { source: "supabase-preaching" },
    allSourcesComplete: true,
    encryptedPath,
    offsite: { ok: true, total: 50, verifiedByRead: 12, verifiedByLedger: 38, pending: 0 },
    now: new Date("2026-09-22T12:00:05.000Z"),
  });

  validateReceipt(receipt);
  assert.equal(receipt.version, 1, "the wire version must stay 1");
  assert.deepEqual(
    Object.keys(receipt.offsite).sort(),
    ["encryptedFileCount", "verified"],
    "the offsite block must carry exactly the two keys the endpoint expects"
  );
  assert.equal(receipt.offsite.verified, true);
  assert.equal(receipt.offsite.encryptedFileCount, 50);
});

test("verified is false, not true, when the counts do not account for every file", () => {
  const f = fixture();
  const encryptedPath = path.join(f.sourceDir, "daily-supabase-preaching.json.enc");
  fs.writeFileSync(encryptedPath, Buffer.from("preaching-enc-bytes"));

  // pending is 0 but the reads do not add up to the total: verified must not
  // claim success, and validateReceipt must reject the receipt outright rather
  // than let a false claim reach the endpoint.
  assert.throws(
    () =>
      createReceipt({
        runId: "run-test-shortfall-1",
        completedAt: "2026-09-22T12:00:00.000Z",
        snapshot: { tables: 10, rows: 100, skipped: 0 },
        sourceBackup: { source: "supabase-preaching" },
        allSourcesComplete: true,
        encryptedPath,
        offsite: { ok: true, total: 50, verifiedByRead: 12, verifiedByLedger: 0, pending: 0 },
        now: new Date("2026-09-22T12:00:05.000Z"),
      }),
    /offsite evidence/
  );
});

test("stale tmp files older than 1 day are swept at top of sync", () => {
  const f = fixture();
  fs.mkdirSync(f.offsiteDir, { recursive: true });
  const staleTmp = path.join(f.offsiteDir, "daily-a.json.enc.tmp-stale-1234");
  const recentTmp = path.join(f.offsiteDir, "daily-b.json.enc.tmp-recent-5678");

  fs.writeFileSync(staleTmp, "stale temp content");
  fs.writeFileSync(recentTmp, "recent temp content");

  // Set stale file mtime to 2 days ago
  const twoDaysAgo = (Date.now() - 2 * 24 * 60 * 60 * 1000) / 1000;
  fs.utimesSync(staleTmp, twoDaysAgo, twoDaysAgo);

  syncOffsiteOnce({ ...f, waitSync: () => {} });

  assert.equal(fs.existsSync(staleTmp), false, "stale temp file older than 1 day was swept");
  assert.equal(fs.existsSync(recentTmp), true, "recent temp file was preserved");
});

test("rows staged before a mid-run throw are still on disk afterwards", () => {
  const f = fixture();
  fs.mkdirSync(f.offsiteDir, { recursive: true });
  const nameA = "daily-a.json.enc";
  const nameB = "daily-b.json.enc";
  const sourceA = path.join(f.sourceDir, nameA);
  const sourceB = path.join(f.sourceDir, nameB);
  const targetA = path.join(f.offsiteDir, nameA);
  const targetB = path.join(f.offsiteDir, nameB);
  const ledgerPath = path.join(f.sourceDir, ".offsite-verified.json");

  fs.writeFileSync(sourceA, "content-a");
  fs.writeFileSync(sourceB, "content-b");
  fs.writeFileSync(targetA, "content-a");
  fs.writeFileSync(targetB, "content-b");

  const readFile = (filePath) => {
    if (filePath === targetB) {
      const error = new Error("mount busy");
      error.code = "EBUSY";
      throw error;
    }
    return fs.readFileSync(filePath);
  };

  const waitSync = () => {
    throw new Error("simulated mid-run crash");
  };

  assert.throws(
    () => syncOffsiteOnce({ ...f, ledgerPath, readFile, waitSync }),
    /simulated mid-run crash/
  );

  const { ledger } = loadLedger(ledgerPath);
  assert.ok(ledger[nameA], "row for file A must be saved on disk before the mid-run throw");
  assert.equal(ledger[nameA].sha256, fileDigest(sourceA));
  assert.equal(ledger[nameB], undefined, "file B was not verified so it must not be in ledger");
});

test("errorTypeName extracts error type name only, never leaking message or paths", () => {
  assert.equal(errorTypeName(new TypeError("secret password at /Users/anthony/data")), "TypeError");
  assert.equal(errorTypeName(new RangeError("critical error in /var/log/secret")), "RangeError");
  assert.equal(errorTypeName(new Error("some sensitive database connection string")), "Error");
  assert.equal(errorTypeName({ name: "CustomTimeoutError" }), "CustomTimeoutError");
  assert.equal(errorTypeName("string error"), "Error");
  assert.equal(errorTypeName(null), "Error");
  assert.equal(errorTypeName(undefined), "Error");
});

test("backup.mjs uncaughtException handler writes heartbeat with error type name only and exits 1", () => {
  const f = fixture();
  const heartbeatPath = path.join(f.root, "heartbeats.jsonl");
  const result = spawnSync(
    process.execPath,
    [path.resolve("scripts/backup.mjs")],
    {
      env: {
        ...process.env,
        CHURCH_BACKUP_LOCK_HELD: "1",
        CHURCH_BACKUP_HEARTBEAT: heartbeatPath,
        CHURCH_BACKUP_DIR: f.sourceDir,
        CHURCH_BACKUP_TEST_CRASH: "uncaught",
      },
      encoding: "utf8",
    }
  );

  assert.equal(result.status, 1, "process must exit non-zero on uncaught exception");
  assert.ok(fs.existsSync(heartbeatPath), "heartbeat file must exist");
  const lines = fs.readFileSync(heartbeatPath, "utf8").trim().split("\n");
  const lastLine = JSON.parse(lines[lines.length - 1]);
  assert.equal(lastLine.job, "church-data-backup");
  assert.equal(lastLine.ok, false);
  assert.equal(lastLine.detail, "TypeError");
  assert.equal(fs.readFileSync(heartbeatPath, "utf8").includes("synthetic test crash"), false);
});

test("backup.mjs unhandledRejection handler writes heartbeat with error type name only and exits 1", () => {
  const f = fixture();
  const heartbeatPath = path.join(f.root, "heartbeats.jsonl");
  const result = spawnSync(
    process.execPath,
    [path.resolve("scripts/backup.mjs")],
    {
      env: {
        ...process.env,
        CHURCH_BACKUP_LOCK_HELD: "1",
        CHURCH_BACKUP_HEARTBEAT: heartbeatPath,
        CHURCH_BACKUP_DIR: f.sourceDir,
        CHURCH_BACKUP_TEST_CRASH: "rejection",
      },
      encoding: "utf8",
    }
  );

  assert.equal(result.status, 1, "process must exit non-zero on unhandled rejection");
  assert.ok(fs.existsSync(heartbeatPath), "heartbeat file must exist");
  const lines = fs.readFileSync(heartbeatPath, "utf8").trim().split("\n");
  const lastLine = JSON.parse(lines[lines.length - 1]);
  assert.equal(lastLine.job, "church-data-backup");
  assert.equal(lastLine.ok, false);
  assert.equal(lastLine.detail, "RangeError");
  assert.equal(fs.readFileSync(heartbeatPath, "utf8").includes("synthetic test rejection"), false);
});

// The previous version of this test spawned scripts/backup.mjs as a subprocess,
// which re-dumped all seven real sources against live Firebase and Supabase before
// it ever reached the offsite phase. It took over three minutes and it exercised
// production services from the test suite. It also required a CHURCH_BACKUP_TEST_HANG
// backdoor inside backup.mjs itself. Both are gone. The timeout is now a small
// exported helper, tested directly here; backup.mjs's use of it is a single call.
test("withTimeout rejects with OFFSITE_TIMEOUT when the work outlasts the deadline", async () => {
  const neverSettles = new Promise(() => {});
  await assert.rejects(
    () => withTimeout(neverSettles, 20),
    (err) => {
      assert.equal(err.code, "OFFSITE_TIMEOUT");
      assert.equal(err.message, "offsite phase timed out");
      return true;
    }
  );
});

test("withTimeout resolves with the work's value when the work wins the race", async () => {
  const value = await withTimeout(Promise.resolve({ ok: true, verified: 3 }), 5000);
  assert.deepEqual(value, { ok: true, verified: 3 });
});

test("withTimeout propagates a genuine failure rather than masking it as a timeout", async () => {
  const boom = Object.assign(new Error("drive unavailable"), { code: "DRIVE_UNAVAILABLE" });
  await assert.rejects(
    () => withTimeout(Promise.reject(boom), 5000),
    (err) => {
      assert.equal(err.code, "DRIVE_UNAVAILABLE");
      return true;
    }
  );
});

test("withTimeout clears its timer so a fast success cannot hold the event loop open", async () => {
  // If the deadline timer were left armed, this test would keep the runner alive
  // for the full 60 seconds and the suite's own wall clock would show it.
  const started = Date.now();
  await withTimeout(Promise.resolve("done"), 60_000);
  assert.ok(Date.now() - started < 1000, "must not wait for the deadline");
});


