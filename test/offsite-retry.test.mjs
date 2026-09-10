import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { syncOffsiteOnce } from "../scripts/lib.mjs";

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "church-offsite-retry-test-"));
  const sourceDir = path.join(root, "local");
  const offsiteRoot = path.join(root, "drive");
  const offsiteDir = path.join(offsiteRoot, "Backups", "church-data");
  fs.mkdirSync(sourceDir);
  fs.mkdirSync(offsiteRoot);
  return { root, sourceDir, offsiteRoot, offsiteDir };
}

test("a transient per-file error is retried with 2, 4, 8 second waits and then succeeds", () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.sourceDir, "daily-a.json.enc"), "alpha bytes");

  let calls = 0;
  const copyFile = (source, target) => {
    calls += 1;
    if (calls <= 3) {
      const error = new Error("mount busy");
      error.code = "EBUSY";
      throw error;
    }
    fs.copyFileSync(source, target);
  };

  const waits = [];
  const result = syncOffsiteOnce({ ...f, copyFile, waitSync: (ms) => waits.push(ms) });

  assert.equal(calls, 4, "the copy is retried until it finally succeeds");
  assert.deepEqual(waits, [2_000, 4_000, 8_000], "the three waits double from a 2 second base");
  assert.equal(result.copied, 1);
  assert.equal(result.recovered, 1, "an in-loop recovery is still counted");
  assert.equal(
    fs.readFileSync(path.join(f.offsiteDir, "daily-a.json.enc"), "utf8"),
    "alpha bytes"
  );
});

test("a persistent transient error still throws OFFSITE_FILE_FAILURE with the failure shape unchanged", () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.sourceDir, "daily-a.json.enc"), "alpha bytes");
  fs.writeFileSync(path.join(f.sourceDir, "daily-b.json.enc"), "beta bytes");

  let calls = 0;
  const copyFile = () => {
    calls += 1;
    const error = new Error("mount still busy");
    error.code = "ETIMEDOUT";
    throw error;
  };

  let thrown;
  try {
    syncOffsiteOnce({ ...f, copyFile, waitSync: () => {} });
  } catch (error) {
    thrown = error;
  }

  assert.ok(thrown, "a genuine persistent failure still throws");
  assert.equal(thrown.code, "OFFSITE_FILE_FAILURE");
  assert.match(thrown.message, /2 encrypted file\(s\) failed:/);
  assert.match(thrown.message, /daily-a\.json\.enc \(ETIMEDOUT\)/);
  assert.match(thrown.message, /daily-b\.json\.enc \(ETIMEDOUT\)/);
  assert.deepEqual(Object.keys(thrown.partial).sort(), [
    "copied", "failed", "recovered", "total", "transient", "verified",
  ].sort());
  assert.equal(thrown.partial.copied, 0);
  assert.equal(thrown.partial.verified, 0);
  assert.equal(thrown.partial.recovered, 0);
  assert.equal(thrown.partial.total, 2);
  assert.equal(thrown.partial.failed, 2);
  assert.equal(thrown.partial.transient, 2);
  // Every attempt for every file was made and none was skipped as
  // non-transient: 4 attempts per file, 2 files.
  assert.equal(calls, 8);
  assert.equal(
    fs.existsSync(path.join(f.offsiteDir, "daily-a.json.enc")),
    false,
    "a file that never verified is not left half-copied on Drive"
  );
});

test("a non-transient error is never retried and is not softened by the post-loop re-check", () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.sourceDir, "daily-a.json.enc"), "alpha bytes");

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
  assert.equal(calls, 1, "a non-transient error burns no retries");
});

test("a file that exhausts its retries but has actually landed on Drive is caught up by the post-loop re-check", () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.sourceDir, "daily-a.json.enc"), "alpha bytes");
  fs.writeFileSync(path.join(f.sourceDir, "daily-b.json.enc"), "beta bytes");

  // Simulates a File Provider mount that finally lands the correct bytes on
  // its own last attempt, but still reports the copy as failed to the
  // caller (a known async race with cloud-backed mounts). Nothing inside
  // this file's own retry loop can see that write land, because the loop
  // only rechecks filesMatch at the START of the next attempt, and this is
  // the file's final attempt. daily-b copies normally.
  let aAttempts = 0;
  const copyFile = (source, target) => {
    if (path.basename(target).startsWith("daily-a.json.enc")) {
      aAttempts += 1;
      if (aAttempts === 4) {
        fs.copyFileSync(source, path.join(f.offsiteDir, "daily-a.json.enc"));
      }
      const error = new Error("mount reported busy");
      error.code = "EAGAIN";
      throw error;
    }
    fs.copyFileSync(source, target);
  };

  const waits = [];
  const result = syncOffsiteOnce({ ...f, copyFile, waitSync: (ms) => waits.push(ms) });

  // No throw: the post-loop re-check found daily-a already matching and
  // moved it out of failures before the error would have been thrown.
  assert.equal(waits.length, 3, "all three retries were spent before the loop moved on");
  assert.equal(result.copied, 1, "daily-b copied normally in the loop");
  assert.equal(result.verified, 1, "daily-a was recovered by the post-loop re-check, not the loop");
  assert.equal(result.total, 2);
  assert.equal(
    fs.readFileSync(path.join(f.offsiteDir, "daily-a.json.enc"), "utf8"),
    "alpha bytes"
  );
});
