#!/usr/bin/env node
/**
 * Heartbeat to the ops monitor (Supabase Edge Function `beat`, schema v1).
 *
 *   node scripts/ops-beat.mjs <job> <start|ok|warn|fail> [detail]
 *
 * URL from OPS_BEAT_URL, token from OPS_TOKEN_CLOUD (header X-Ops-Token).
 * When either is unset this is a no-op with one log line, so nothing breaks
 * before the monitor exists. A beat never fails the job it reports on.
 * Detail is plain text, at most 140 characters, counts only.
 */
import { fileURLToPath } from "node:url";

export const BEAT_STATUSES = new Set(["start", "ok", "warn", "fail"]);

export function buildBeat({ job, status, host = "gha", detail, runId, durationS, now = new Date() }) {
  if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(job)) throw new Error("invalid job id");
  if (!BEAT_STATUSES.has(status)) throw new Error("invalid beat status");
  const beat = { v: 1, job, host, status, ts: now.toISOString() };
  if (runId) beat.run_id = String(runId).slice(0, 64);
  if (Number.isFinite(durationS)) beat.duration_s = Math.max(0, Math.round(durationS));
  if (detail) beat.detail = String(detail).replace(/\s+/g, " ").slice(0, 140);
  return beat;
}

export async function sendBeat(fields, { env = process.env, fetchImpl = fetch, log = console.log } = {}) {
  const url = String(env.OPS_BEAT_URL ?? "").trim();
  const token = String(env.OPS_TOKEN_CLOUD ?? "").trim();
  if (!url || !token) {
    log(`  .. ops beat skipped (${fields.status}): OPS_BEAT_URL or OPS_TOKEN_CLOUD not set`);
    return { ok: false, skipped: true };
  }
  try {
    const beat = buildBeat({ runId: env.GITHUB_RUN_ID, ...fields });
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Ops-Token": token },
      body: JSON.stringify(beat),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      log(`  .. ops beat not accepted (${fields.status}): http_${res.status}`);
      return { ok: false, status: res.status };
    }
    return { ok: true };
  } catch (error) {
    log(`  .. ops beat failed (${fields.status}): ${error?.name ?? "Error"}`);
    return { ok: false };
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [job, status, ...rest] = process.argv.slice(2);
  await sendBeat({ job, status, detail: rest.join(" ") || undefined });
}
