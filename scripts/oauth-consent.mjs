#!/usr/bin/env node
/**
 * One-time Google consent for the Drive backups (spec P2-B step A-2).
 *
 *   node scripts/oauth-consent.mjs --client-json ~/Downloads/client_secret_XXXX.json
 *
 * Run it once on the Mac, signed in to GitHub (`gh auth status`). It:
 *   1. reads the Desktop OAuth client file downloaded from Google Cloud,
 *   2. opens Google's consent page in the browser (loopback flow with PKCE,
 *      scope drive.file only: the app sees only files it creates itself),
 *   3. receives the answer on http://127.0.0.1:<random port>,
 *   4. writes GDRIVE_REFRESH_TOKEN, GDRIVE_CLIENT_ID and GDRIVE_CLIENT_SECRET
 *      straight into GitHub Actions secrets with `gh secret set` (stdin), for
 *      every repository named (default: church-data-backup and browser-shield).
 *
 * No secret is printed, logged or written to disk. Only names and counts are
 * shown. Options:
 *   --repo owner/name     (repeatable; replaces the default list)
 *   --no-client-secrets   set only the refresh token (client id/secret already set)
 *   --timeout-seconds N   how long to wait for the browser (default 300)
 *
 * Node built-ins only, so it runs from a fresh clone without npm install.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const SCOPE = "https://www.googleapis.com/auth/drive.file";
export const DEFAULT_REPOS = ["lovelaceaml-hub/church-data-backup", "lovelaceaml-hub/browser-shield"];

export function parseClientJson(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("the client file is not valid JSON");
  }
  const client = parsed.installed;
  if (!client) {
    throw new Error('the client file is not a "Desktop app" client (expected an "installed" section); create a Desktop client');
  }
  if (!client.client_id || !client.client_secret) throw new Error("the client file has no client_id or client_secret");
  return { clientId: client.client_id, clientSecret: client.client_secret };
}

export function pkcePair() {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function buildAuthUrl({ clientId, redirectUri, challenge, state }) {
  const url = new URL(AUTH_URL);
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: SCOPE,
    access_type: "offline",
    prompt: "consent", // always issue a refresh token, even on a second run
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  }).toString();
  return url.toString();
}

export async function exchangeCode({ code, clientId, clientSecret, redirectUri, verifier, fetchImpl = fetch }) {
  const res = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      grant_type: "authorization_code",
    }).toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Google refused the code (${body.error ?? `http_${res.status}`})`);
  if (!body.refresh_token) {
    throw new Error("Google returned no refresh token; remove the app at myaccount.google.com/permissions and run this again");
  }
  const scopes = String(body.scope ?? "").split(" ").filter(Boolean);
  const driveScopes = scopes.filter((scope) => scope.includes("/auth/drive"));
  if (driveScopes.length !== 1 || driveScopes[0] !== SCOPE) {
    throw new Error("the grant is not exactly drive.file; check the consent screen scopes and run this again");
  }
  return { refreshToken: body.refresh_token };
}

/** `gh secret set NAME -R repo` with the value on stdin: never on a command line. */
export function setSecret({ repo, name, value, spawnSyncImpl = spawnSync }) {
  const result = spawnSyncImpl("gh", ["secret", "set", name, "-R", repo], {
    input: value,
    encoding: "utf8",
    stdio: ["pipe", "ignore", "pipe"],
  });
  if (result.status !== 0) throw new Error(`gh secret set ${name} -R ${repo} failed (exit ${result.status})`);
}

/** Wait for Google's redirect on the loopback server. Resolves with the code. */
export function waitForCode({ server, state, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for the browser")), timeoutMs);
    server.on("request", (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname !== "/") {
        res.writeHead(404).end();
        return;
      }
      const error = url.searchParams.get("error");
      const code = url.searchParams.get("code");
      const gotState = url.searchParams.get("state");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      if (error || !code || gotState !== state) {
        res.end("<p>Consent was not completed. Return to the terminal.</p>");
        clearTimeout(timer);
        reject(new Error(error ? `consent declined (${error})` : "the answer did not match this sign-in"));
        return;
      }
      res.end("<p>Done. You can close this tab and return to the terminal.</p>");
      clearTimeout(timer);
      resolve(code);
    });
  });
}

export async function runConsent({
  clientJsonPath,
  repos = DEFAULT_REPOS,
  includeClient = true,
  timeoutMs = 300_000,
  fetchImpl = fetch,
  spawnSyncImpl = spawnSync,
  openBrowser = defaultOpen,
  log = console.log,
}) {
  const { clientId, clientSecret } = parseClientJson(fs.readFileSync(clientJsonPath, "utf8"));
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const redirectUri = `http://127.0.0.1:${server.address().port}`;
  const { verifier, challenge } = pkcePair();
  const state = randomBytes(16).toString("hex");
  const authUrl = buildAuthUrl({ clientId, redirectUri, challenge, state });

  try {
    const codePromise = waitForCode({ server, state, timeoutMs });
    log("Opening Google's consent page. Sign in as lovelace.aml@gmail.com and allow access.");
    log("If the browser does not open, paste this address into it (it holds no secret):");
    log(`  ${authUrl}\n`);
    openBrowser(authUrl);
    const code = await codePromise;
    const { refreshToken } = await exchangeCode({ code, clientId, clientSecret, redirectUri, verifier, fetchImpl });

    const values = { GDRIVE_REFRESH_TOKEN: refreshToken, ...(includeClient ? { GDRIVE_CLIENT_ID: clientId, GDRIVE_CLIENT_SECRET: clientSecret } : {}) };
    let count = 0;
    for (const repo of repos) {
      for (const [name, value] of Object.entries(values)) {
        setSecret({ repo, name, value, spawnSyncImpl });
        count += 1;
      }
      log(`  ok  ${repo}: ${Object.keys(values).join(", ")} set (values not shown)`);
    }
    log(`\nDone: ${count} secret(s) in ${repos.length} repositor${repos.length === 1 ? "y" : "ies"}.`);
    log("You can now delete the downloaded client file.");
    return { count, repos: repos.length };
  } finally {
    server.close();
  }
}

function defaultOpen(url) {
  const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  try {
    spawn(opener, [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {
    /* the address is printed above */
  }
}

function parseArgs(argv) {
  const out = { repos: [], includeClient: true, timeoutMs: 300_000 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--client-json") out.clientJsonPath = argv[++i];
    else if (arg === "--repo") out.repos.push(argv[++i]);
    else if (arg === "--no-client-secrets") out.includeClient = false;
    else if (arg === "--timeout-seconds") out.timeoutMs = Number(argv[++i]) * 1000;
    else throw new Error(`unknown option ${arg}`);
  }
  if (!out.repos.length) out.repos = DEFAULT_REPOS;
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (!options.clientJsonPath) throw new Error("--client-json <path to the downloaded Desktop client file> is required");
    const auth = spawnSync("gh", ["auth", "status"], { stdio: "ignore" });
    if (auth.status !== 0) throw new Error("GitHub CLI is not signed in; run: gh auth login");
    await runConsent(options);
  } catch (error) {
    console.error(`FAILED: ${error?.message ?? error}`);
    process.exit(1);
  }
}
