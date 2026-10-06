import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DEFAULT_REPOS, SCOPE, buildAuthUrl, exchangeCode, parseClientJson, runConsent } from "../scripts/oauth-consent.mjs";

const CLIENT = { installed: { client_id: "123-synthetic.apps.googleusercontent.com", client_secret: "synthetic-client-secret" } };

test("only a Desktop client file is accepted", () => {
  assert.deepEqual(parseClientJson(JSON.stringify(CLIENT)), { clientId: CLIENT.installed.client_id, clientSecret: "synthetic-client-secret" });
  assert.throws(() => parseClientJson(JSON.stringify({ web: CLIENT.installed })), /Desktop app/);
  assert.throws(() => parseClientJson("{"), /not valid JSON/);
});

test("the consent address asks for drive.file only, offline, with PKCE and state", () => {
  const url = new URL(buildAuthUrl({ clientId: "cid", redirectUri: "http://127.0.0.1:5555", challenge: "ch", state: "st" }));
  assert.equal(url.searchParams.get("scope"), SCOPE);
  assert.equal(url.searchParams.get("access_type"), "offline");
  assert.equal(url.searchParams.get("prompt"), "consent");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("state"), "st");
  assert.equal(url.searchParams.get("client_secret"), null);
});

test("a grant without a refresh token, or with a wider Drive scope, is refused", async () => {
  const reply = (body) => async () => new Response(JSON.stringify(body), { status: 200 });
  const base = { code: "c", clientId: "i", clientSecret: "s", redirectUri: "r", verifier: "v" };
  await assert.rejects(exchangeCode({ ...base, fetchImpl: reply({ access_token: "a", scope: SCOPE }) }), /no refresh token/);
  await assert.rejects(exchangeCode({ ...base, fetchImpl: reply({ refresh_token: "x", scope: "https://www.googleapis.com/auth/drive" }) }), /not exactly drive.file/);
  assert.deepEqual(await exchangeCode({ ...base, fetchImpl: reply({ refresh_token: "x", scope: `openid ${SCOPE}` }) }), { refreshToken: "x" });
});

test("the loopback flow writes every secret through gh stdin to both repositories and prints none", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oauth-consent-"));
  const clientPath = path.join(dir, "client_secret_synthetic.json");
  fs.writeFileSync(clientPath, JSON.stringify(CLIENT));
  const ghCalls = [];
  const logs = [];
  const tokenFetch = async (url, init) => {
    assert.equal(url, "https://oauth2.googleapis.com/token");
    const body = new URLSearchParams(init.body);
    assert.equal(body.get("code"), "synthetic-code");
    assert.ok(body.get("code_verifier"));
    return new Response(JSON.stringify({ refresh_token: "synthetic-refresh-token", access_token: "a", scope: SCOPE }), { status: 200 });
  };
  const openBrowser = (authUrl) => {
    const parsed = new URL(authUrl);
    const redirect = new URL(parsed.searchParams.get("redirect_uri"));
    redirect.searchParams.set("code", "synthetic-code");
    redirect.searchParams.set("state", parsed.searchParams.get("state"));
    setTimeout(() => fetch(redirect).catch(() => {}), 10);
  };
  const result = await runConsent({
    clientJsonPath: clientPath,
    fetchImpl: tokenFetch,
    openBrowser,
    spawnSyncImpl: (command, args, options) => {
      ghCalls.push({ command, args, input: options.input });
      return { status: 0 };
    },
    log: (line) => logs.push(String(line)),
    timeoutMs: 5000,
  });
  assert.equal(result.count, 6);
  assert.deepEqual(DEFAULT_REPOS, ["lovelaceaml-hub/church-data-backup", "lovelaceaml-hub/browser-shield"]);
  for (const repo of DEFAULT_REPOS) {
    for (const name of ["GDRIVE_REFRESH_TOKEN", "GDRIVE_CLIENT_ID", "GDRIVE_CLIENT_SECRET"]) {
      assert.ok(ghCalls.some((c) => c.command === "gh" && c.args.join(" ") === `secret set ${name} -R ${repo}`), `${name} ${repo}`);
    }
  }
  assert.equal(ghCalls.find((c) => c.args[2] === "GDRIVE_REFRESH_TOKEN").input, "synthetic-refresh-token");
  for (const call of ghCalls) assert.ok(!call.args.some((a) => a.includes("synthetic-refresh") || a.includes("synthetic-client-secret")));
  const printed = logs.join("\n");
  assert.ok(!printed.includes("synthetic-refresh-token"));
  assert.ok(!printed.includes("synthetic-client-secret"));
});

test("a wrong state from the browser is refused", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oauth-consent-"));
  const clientPath = path.join(dir, "c.json");
  fs.writeFileSync(clientPath, JSON.stringify(CLIENT));
  const openBrowser = (authUrl) => {
    const redirect = new URL(new URL(authUrl).searchParams.get("redirect_uri"));
    redirect.searchParams.set("code", "c");
    redirect.searchParams.set("state", "forged");
    setTimeout(() => fetch(redirect).catch(() => {}), 10);
  };
  await assert.rejects(
    runConsent({ clientJsonPath: clientPath, openBrowser, fetchImpl: async () => { throw new Error("must not exchange"); }, spawnSyncImpl: () => { throw new Error("must not set"); }, log: () => {}, timeoutMs: 5000 }),
    /did not match/,
  );
});
