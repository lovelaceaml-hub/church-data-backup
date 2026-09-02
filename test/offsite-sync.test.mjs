import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { promoteWeeklyCopies, syncOffsite, syncOffsiteOnce } from "../scripts/lib.mjs";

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
