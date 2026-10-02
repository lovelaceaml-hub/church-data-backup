import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

// Must come before the lib.mjs import; see test/_isolate.mjs for why.
import { TEST_ROOT } from "./_isolate.mjs";

import {
  LOCK_BUSY_STATUS,
  decryptFrom,
  decryptStream,
  encryptStreamTo,
  fileDigest,
  heartbeat,
  passphrase,
  requirePassphrase,
  runNodeChild,
  runUnderLock,
} from "../scripts/lib.mjs";

const PASS = "test-passphrase-not-a-secret";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = path.join(HERE, "..", "scripts");

function scratch(label) {
  return fs.mkdtempSync(path.join(TEST_ROOT, `${label}-`));
}

// A stream of `count` chunks that each carry a recognisable plaintext marker,
// so the poll below can tell plaintext apart from ciphertext.
function markedStream(count, chunkBytes = 256 * 1024) {
  const marker = Buffer.from("PLAINTEXT-MARKER-");
  let sent = 0;
  return Readable.from((async function* generate() {
    while (sent < count) {
      sent += 1;
      const chunk = Buffer.alloc(chunkBytes, 0x61);
      marker.copy(chunk, 0);
      await new Promise((resolve) => setImmediate(resolve));
      yield chunk;
    }
  })());
}

test("encryptStreamTo round-trips through decryptFrom and plain openssl, with the plaintext hash", async () => {
  const dir = scratch("enc");
  const plain = crypto.randomBytes(3 * 1024 * 1024 + 17);
  const file = path.join(dir, "daily-x.tar.enc");
  const result = await encryptStreamTo(file, Readable.from([plain.subarray(0, 1000), plain.subarray(1000)]), PASS);

  assert.equal(result.plaintextBytes, plain.length);
  assert.equal(result.plaintextSha256, crypto.createHash("sha256").update(plain).digest("hex"));
  assert.equal(result.encryptedBytes, fs.statSync(file).size);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(decryptFrom(file, PASS).equals(plain), "decryptFrom opens it");

  const viaOpenssl = spawnSync(
    "/usr/bin/openssl",
    ["enc", "-d", "-aes-256-cbc", "-pbkdf2", "-md", "sha256", "-pass", "env:P", "-in", file],
    { env: { ...process.env, P: PASS }, maxBuffer: 64 * 1024 * 1024 }
  );
  assert.equal(viaOpenssl.status, 0);
  assert.ok(viaOpenssl.stdout.equals(plain), "the plain openssl command opens it");
  assert.deepEqual(fs.readdirSync(dir), ["daily-x.tar.enc"], "no .tmp is left behind");
});

test("gzip mode hashes the plaintext before compression and decrypts to gzip of it", async () => {
  const dir = scratch("gz");
  const plain = Buffer.from("line of text\n".repeat(50_000));
  const file = path.join(dir, "daily-x.tar.gz.enc");
  const result = await encryptStreamTo(file, Readable.from([plain]), PASS, { gzip: true });
  assert.equal(result.plaintextSha256, crypto.createHash("sha256").update(plain).digest("hex"));
  assert.ok(result.encryptedBytes < plain.length / 10, "text compresses");
  assert.ok(zlib.gunzipSync(decryptFrom(file, PASS)).equals(plain));
});

test("no plaintext file appears in the folder while a stream is being encrypted", async () => {
  const dir = scratch("poll");
  const file = path.join(dir, "daily-x.tar.enc");
  const seen = new Set();
  let plaintextSeen = false;
  const poll = setInterval(() => {
    for (const name of fs.readdirSync(dir)) {
      seen.add(name);
      try {
        const head = fs.readFileSync(path.join(dir, name)).subarray(0, 4096);
        if (head.includes("PLAINTEXT-MARKER")) plaintextSeen = true;
      } catch {
        // renamed between readdir and read
      }
    }
  }, 2);
  try {
    await encryptStreamTo(file, markedStream(80), PASS);
  } finally {
    clearInterval(poll);
  }
  for (const name of fs.readdirSync(dir)) seen.add(name);
  assert.equal(plaintextSeen, false, "no file in the folder ever held plaintext");
  for (const name of seen) assert.match(name, /^daily-x\.tar\.enc(\.tmp)?$/);
  assert.ok(decryptFrom(file, PASS).includes("PLAINTEXT-MARKER"));
});

test("an aborted encryption kills openssl and removes the .tmp", async () => {
  const dir = scratch("abort");
  const file = path.join(dir, "daily-x.tar.enc");
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(encryptStreamTo(file, markedStream(100_000), PASS, { signal: controller.signal }));
  assert.deepEqual(fs.readdirSync(dir), [], "neither the .tmp nor a final file remains");
});

test("a source stream error removes the .tmp and rejects", async () => {
  const dir = scratch("srcerr");
  const file = path.join(dir, "daily-x.tar.enc");
  const failing = new Readable({
    read() {
      this.destroy(new Error("source vanished"));
    },
  });
  await assert.rejects(encryptStreamTo(file, failing, PASS), /source vanished/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("decryptStream streams the plaintext and its done promise rejects on a wrong passphrase", async () => {
  const dir = scratch("dec");
  const plain = crypto.randomBytes(1024 * 1024);
  const file = path.join(dir, "daily-x.tar.enc");
  await encryptStreamTo(file, Readable.from([plain]), PASS);

  const good = decryptStream(file, PASS);
  const chunks = [];
  for await (const chunk of good.stream) chunks.push(chunk);
  await good.done;
  assert.ok(Buffer.concat(chunks).equals(plain));

  // openssl's CBC mode has no authentication: about 1 wrong passphrase in 256
  // passes the padding check and yields garbage with exit 0. So the rule is
  // "rejects OR returns different bytes"; every caller that trusts a file
  // compares its plaintext SHA-256 (checkSnapshot, the mirror index).
  const bad = decryptStream(file, "wrong");
  const badChunks = [];
  for await (const chunk of bad.stream) badChunks.push(chunk);
  const failed = await bad.done.then(() => false, (error) => error.code === "DECRYPT_FAILED");
  assert.ok(failed || !Buffer.concat(badChunks).equals(plain));
});

test("fileDigest hashes in chunks by default and keeps the injected readFile seam", () => {
  const dir = scratch("digest");
  const file = path.join(dir, "f.bin");
  const data = crypto.randomBytes(20 * 1024 * 1024 + 5);
  fs.writeFileSync(file, data);
  const expected = crypto.createHash("sha256").update(data).digest("hex");
  assert.equal(fileDigest(file), expected);

  let calls = 0;
  const injected = (target) => {
    calls += 1;
    return fs.readFileSync(target);
  };
  assert.equal(fileDigest(file, injected), expected);
  assert.equal(calls, 1, "an injected reader is still called exactly once");
});

test(
  "a 2.2 GiB sparse file hashes correctly with resident memory under 200 MB",
  { skip: process.env.MAC_BACKUP_LARGE_TESTS === "1" ? false : "set MAC_BACKUP_LARGE_TESTS=1" },
  () => {
    const dir = scratch("large");
    const file = path.join(dir, "sparse.bin");
    const size = Math.floor(2.2 * 1024 ** 3);
    fs.closeSync(fs.openSync(file, "w"));
    fs.truncateSync(file, size);
    // Hash in a fresh process so this suite's own memory does not count.
    const probe = `
      import { fileDigest } from ${JSON.stringify(path.join(SCRIPTS, "lib.mjs"))};
      const digest = fileDigest(${JSON.stringify(file)});
      console.log(JSON.stringify({ digest, maxRssKb: process.resourceUsage().maxRSS }));
    `;
    const out = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", probe], { encoding: "utf8" }));
    const expected = execFileSync("/usr/bin/shasum", ["-a", "256", file], { encoding: "utf8" }).split(" ")[0];
    assert.equal(out.digest, expected);
    const rssBytes = out.maxRssKb > 10_000_000 ? out.maxRssKb : out.maxRssKb * 1024;
    assert.ok(rssBytes < 200 * 1024 * 1024, `max resident memory was ${(rssBytes / 1e6).toFixed(0)} MB`);
    fs.rmSync(file);
  }
);

test("heartbeat writes the given job name to the given target", () => {
  const target = path.join(scratch("hb"), "hb.jsonl");
  heartbeat(true, "3 of 3 sets ok", { job: "mac-data-backup", target });
  heartbeat(false, "offsite phase started", { job: "mac-data-backup", target });
  const lines = fs.readFileSync(target, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((line) => [line.job, line.ok, line.detail]), [
    ["mac-data-backup", true, "3 of 3 sets ok"],
    ["mac-data-backup", false, "offsite phase started"],
  ]);
});

function execSpy(keychainValue) {
  const calls = [];
  const exec = (command, args) => {
    calls.push([command, ...args]);
    if (command === "/usr/bin/security" && args[0] === "find-generic-password") {
      if (keychainValue === undefined) throw Object.assign(new Error("not found"), { status: 44 });
      return `${keychainValue}\n`;
    }
    if (command === "/usr/bin/openssl") return "generated-value\n";
    return "";
  };
  return { exec, calls };
}

test("requirePassphrase reads the env or the Keychain and never writes the Keychain", () => {
  assert.equal(requirePassphrase({ env: { BACKUP_PASSPHRASE: " from-env " }, exec: execSpy().exec }), "from-env");

  const found = execSpy("from-keychain");
  assert.equal(requirePassphrase({ env: {}, exec: found.exec }), "from-keychain");

  const missing = execSpy(undefined);
  assert.throws(() => requirePassphrase({ env: {}, exec: missing.exec }), (error) => error.code === "PASSPHRASE_UNAVAILABLE");
  for (const spy of [found, missing]) {
    assert.ok(spy.calls.every((call) => !call.includes("add-generic-password")), "never adds or overwrites");
    assert.ok(spy.calls.every((call) => call[0] !== "/usr/bin/openssl"), "never generates");
  }
});

test("church passphrase() refuses to generate a new key once encrypted backups exist", () => {
  const missing = execSpy(undefined);
  assert.throws(
    () => passphrase({ env: {}, exec: missing.exec, backupsExist: () => true }),
    (error) => error.code === "PASSPHRASE_UNAVAILABLE"
  );
  assert.ok(missing.calls.every((call) => !call.includes("add-generic-password")));

  // With no backups anywhere, generation still needs the explicit first-run flag.
  const noFlag = execSpy(undefined);
  assert.throws(
    () => passphrase({ env: {}, exec: noFlag.exec, backupsExist: () => false }),
    (error) => error.code === "PASSPHRASE_UNAVAILABLE"
  );
  assert.ok(noFlag.calls.every((call) => !call.includes("add-generic-password")));

  // The explicit first-run bootstrap on an empty Mac (spy only, no real Keychain).
  const firstRun = execSpy(undefined);
  assert.equal(
    passphrase({ env: { CHURCH_BACKUP_ALLOW_NEW_PASSPHRASE: "1" }, exec: firstRun.exec, backupsExist: () => false }),
    "generated-value"
  );
  assert.ok(firstRun.calls.some((call) => call.includes("add-generic-password")));

  // The default check fails closed: an unreadable backup folder counts as "backups may exist".
  const locked = path.join(TEST_ROOT, "local");
  fs.mkdirSync(locked, { recursive: true });
  fs.chmodSync(locked, 0o000);
  try {
    const spy = execSpy(undefined);
    assert.throws(
      () => passphrase({ env: { CHURCH_BACKUP_ALLOW_NEW_PASSPHRASE: "1" }, exec: spy.exec }),
      (error) => error.code === "PASSPHRASE_UNAVAILABLE"
    );
    assert.ok(spy.calls.every((call) => !call.includes("add-generic-password")));
  } finally {
    fs.chmodSync(locked, 0o700);
  }
});

function holdLock(lockFile) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const holder = spawn("/usr/bin/lockf", ["-k", lockFile, "/bin/sleep", "30"], { stdio: "ignore" });
  // Wait until the holder really owns the lock: a zero-wait probe must time out.
  for (let i = 0; i < 200; i += 1) {
    const probe = spawnSync("/usr/bin/lockf", ["-s", "-k", "-t", "0", lockFile, "/usr/bin/true"]);
    if (probe.status === LOCK_BUSY_STATUS) return holder;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  holder.kill("SIGKILL");
  throw new Error("could not take the test lock");
}

test("runUnderLock runs the script inside the lock, and reports a busy lock after the wait", () => {
  const dir = scratch("lock");
  const lockFile = path.join(dir, ".backup.lock");
  const marker = path.join(dir, "ran.txt");
  const script = path.join(dir, "child.mjs");
  fs.writeFileSync(
    script,
    `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, process.env.TEST_LOCK_HELD ?? ""); process.exit(3);`
  );

  const free = runUnderLock({ lockFile, script, envFlag: "TEST_LOCK_HELD", waitSeconds: 5 });
  assert.equal(free.status, 3, "the child's own exit status comes back");
  assert.equal(free.busy, false);
  assert.equal(fs.readFileSync(marker, "utf8"), "1", "the child sees the held flag");
  assert.deepEqual(runUnderLock({ lockFile, script, envFlag: "TEST_LOCK_HELD", waitSeconds: 5, env: { TEST_LOCK_HELD: "1" } }), { held: true });

  fs.rmSync(marker);
  const holder = holdLock(lockFile);
  try {
    const busy = runUnderLock({ lockFile, script, envFlag: "TEST_LOCK_HELD", waitSeconds: 0 });
    assert.equal(busy.busy, true);
    assert.equal(fs.existsSync(marker), false, "the script never ran");
  } finally {
    holder.kill("SIGKILL");
  }
});

test("the church job stops with a red 'backup lock busy' heartbeat instead of waiting forever", () => {
  const local = path.join(TEST_ROOT, "church-lock-busy");
  const lockFile = path.join(local, ".backup.lock");
  const beat = path.join(local, "heartbeats.jsonl");
  const holder = holdLock(lockFile);
  try {
    const run = spawnSync(process.execPath, [path.join(SCRIPTS, "backup.mjs")], {
      env: {
        ...process.env,
        // A throwaway HOME means that, even if the lock were somehow free, the
        // inner run could reach no credentials and send no receipt.
        HOME: local,
        CHURCH_BACKUP_DIR: local,
        CHURCH_BACKUP_HEARTBEAT: beat,
        CHURCH_BACKUP_LOCK_WAIT_SECONDS: "0",
      },
      encoding: "utf8",
    });
    assert.equal(run.status, 1);
    const last = JSON.parse(fs.readFileSync(beat, "utf8").trim().split("\n").at(-1));
    assert.equal(last.job, "church-data-backup");
    assert.equal(last.ok, false);
    assert.equal(last.detail, "backup lock busy");
  } finally {
    holder.kill("SIGKILL");
  }
});

test("runNodeChild returns the child's result line and passes other output through", async () => {
  const script = path.join(scratch("child"), "ok.mjs");
  fs.writeFileSync(
    script,
    `import { reportChildResult } from ${JSON.stringify(path.join(SCRIPTS, "lib.mjs"))};
     console.log("hello from the child");
     reportChildResult({ ok: true, verified: 4 });`
  );
  const outcome = await runNodeChild({ script, timeoutMs: 10_000 });
  assert.equal(outcome.timedOut, false);
  assert.equal(outcome.code, 0);
  assert.deepEqual(outcome.result, { ok: true, verified: 4 });
});

test("runNodeChild kills a child stuck in a synchronous wait at the deadline", async () => {
  const script = path.join(scratch("hang"), "hang.mjs");
  // A synchronous wait stands in for a stuck Drive read: no timer inside this
  // process could interrupt it, only a kill from outside.
  fs.writeFileSync(script, "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);");
  const started = Date.now();
  const outcome = await runNodeChild({ script, timeoutMs: 300, graceMs: 200 });
  assert.equal(outcome.timedOut, true);
  assert.equal(outcome.result, undefined);
  assert.ok(Date.now() - started < 5_000, "killed promptly, not after the 60 s wait");
});

test("the church offsite child syncs the configured folders and reports the result", async () => {
  const root = scratch("church-child");
  const local = path.join(root, "local");
  const drive = path.join(root, "drive");
  fs.mkdirSync(local);
  fs.mkdirSync(drive);
  fs.writeFileSync(path.join(local, "daily-2026-10-02-demo.json.enc"), "encrypted bytes");
  const outcome = await runNodeChild({
    script: path.join(SCRIPTS, "offsite-child.mjs"),
    env: {
      ...process.env,
      CHURCH_BACKUP_DIR: local,
      CHURCH_BACKUP_OFFSITE_ROOT: drive,
      CHURCH_BACKUP_OFFSITE: path.join(drive, "Backups", "church-data"),
      CHURCH_BACKUP_VERIFIED_LEDGER: path.join(local, ".offsite-verified.json"),
    },
    timeoutMs: 20_000,
  });
  assert.equal(outcome.result.ok, true);
  assert.equal(outcome.result.copied, 1);
  assert.ok(fs.existsSync(path.join(drive, "Backups", "church-data", "daily-2026-10-02-demo.json.enc")));
});
