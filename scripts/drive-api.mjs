/**
 * Google Drive by API, for the cloud church backup (spec P2-B section A4).
 *
 * Auth is a user OAuth refresh token with the `drive.file` scope only: the app
 * can see and change the files and folders it created itself and nothing else
 * in the Drive. A service account cannot be used because it has no storage
 * quota in a consumer My Drive.
 *
 * Every upload is verified against Drive's own size, md5Checksum and
 * sha256Checksum, so a copy counts as verified without downloading it.
 *
 * Old copies are only ever trashed (Drive empties its trash after 30 days),
 * never deleted.
 *
 * Portable: fetch only. No mount, no HOME, no Keychain. Every function takes a
 * fetchImpl so tests run against a mock and never reach Google.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";

export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const API = "https://www.googleapis.com/drive/v3";
export const UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
export const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
export const FOLDER_MIME = "application/vnd.google-apps.folder";
export const APP_FOLDER_NAME = "church-data (cloud)";
export const APP_TAG = { key: "cdb", value: "v1" };

/** Chunk size for resumable uploads: a multiple of 256 KiB, as Drive requires. */
export const CHUNK_BYTES = 8 * 1024 * 1024;

export const RETENTION = { daily: 14, weekly: 8, monthly: 12, adhoc: 14 };

export class DriveError extends Error {
  constructor(message, { status, code } = {}) {
    super(message);
    this.name = "DriveError";
    this.status = status;
    this.code = code ?? (status ? `http_${status}` : "drive_error");
  }
}

const sleepDefault = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function retryable(status) {
  return status === 408 || status === 429 || status >= 500;
}

/** Hashes Drive reports, computed locally the same way. */
export function digests(buffer) {
  return {
    bytes: buffer.length,
    md5: createHash("md5").update(buffer).digest("hex"),
    sha256: createHash("sha256").update(buffer).digest("hex"),
  };
}

export function digestsOfFile(filePath) {
  return digests(fs.readFileSync(filePath));
}

/** Exchange the refresh token for a one-hour access token. */
export async function getAccessToken({ clientId, clientSecret, refreshToken, fetchImpl = fetch }) {
  if (!clientId || !clientSecret || !refreshToken) throw new DriveError("Drive credentials are not configured", { code: "drive_not_configured" });
  const res = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }).toString(),
    signal: AbortSignal.timeout(30_000),
  });
  let body = {};
  try {
    body = await res.json();
  } catch {
    body = {};
  }
  if (!res.ok || typeof body.access_token !== "string") {
    // invalid_grant means revoked, expired (consent screen left in Testing), or
    // unused for six months. Only the error code is reported, never a value.
    throw new DriveError(`Drive token refresh failed (${body.error ?? `http_${res.status}`})`, { status: res.status, code: body.error ?? "token_refresh_failed" });
  }
  if (typeof body.scope === "string" && body.scope.split(" ").some((scope) => scope.includes("/auth/drive") && scope !== DRIVE_FILE_SCOPE)) {
    // The job was designed for drive.file only. A broader grant would expose
    // the rest of the Drive to a GitHub secret.
    throw new DriveError("Drive token carries a broader scope than drive.file", { code: "scope_too_broad" });
  }
  return body.access_token;
}

/**
 * A small Drive client bound to one access token.
 */
export function createDrive({ token, fetchImpl = fetch, sleep = sleepDefault, attempts = 4, chunkBytes = CHUNK_BYTES, pollDelayMs = 2_000, polls = 5 }) {
  async function call(url, { method = "GET", headers = {}, body, expect = "json", okStatuses = [] } = {}) {
    let lastError;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      let res;
      try {
        res = await fetchImpl(url, {
          method,
          headers: { Authorization: `Bearer ${token}`, ...headers },
          body,
          signal: AbortSignal.timeout(120_000),
        });
      } catch (error) {
        lastError = new DriveError(`Drive network error: ${error?.name ?? "Error"}`, { code: "network_error" });
        if (attempt < attempts) await sleep(500 * 2 ** attempt);
        continue;
      }
      if (res.ok || okStatuses.includes(res.status)) {
        if (expect === "json") return res.status === 204 ? {} : res.json();
        return res;
      }
      const text = await res.text().catch(() => "");
      let reason = "";
      try {
        reason = JSON.parse(text)?.error?.errors?.[0]?.reason ?? JSON.parse(text)?.error?.status ?? "";
      } catch {
        reason = "";
      }
      lastError = new DriveError(`Drive ${method} failed: ${res.status}${reason ? ` ${reason}` : ""}`, { status: res.status });
      if (!retryable(res.status) || attempt === attempts) throw lastError;
      await sleep(500 * 2 ** attempt);
    }
    throw lastError;
  }

  const drive = {
    call,

    async getFile(id, fields = "id,name,size,md5Checksum,sha256Checksum,appProperties,trashed,parents") {
      return call(`${API}/files/${encodeURIComponent(id)}?fields=${encodeURIComponent(fields)}&supportsAllDrives=false`);
    },

    async listFiles(q, fields = "id,name,size,createdTime,appProperties,md5Checksum,sha256Checksum") {
      const files = [];
      let pageToken;
      do {
        const params = new URLSearchParams({
          q,
          fields: `nextPageToken,files(${fields})`,
          pageSize: "1000",
          spaces: "drive",
        });
        if (pageToken) params.set("pageToken", pageToken);
        const page = await call(`${API}/files?${params}`);
        files.push(...(page.files ?? []));
        pageToken = page.nextPageToken;
      } while (pageToken);
      return files;
    },

    /** The app folder at My Drive root, if this app created one (drive.file sees only its own). */
    async findAppFolder(name = APP_FOLDER_NAME) {
      const escaped = name.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
      const found = await drive.listFiles(
        `name = '${escaped}' and mimeType = '${FOLDER_MIME}' and trashed = false`,
        "id,name,createdTime",
      );
      return found.sort((a, b) => String(a.createdTime).localeCompare(String(b.createdTime)))[0] ?? null;
    },

    async createFolder(name = APP_FOLDER_NAME) {
      return call(`${API}/files?fields=id,name`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, mimeType: FOLDER_MIME, appProperties: { [APP_TAG.key]: APP_TAG.value, role: "folder" } }),
      });
    },

    async listPermissions(id) {
      const out = [];
      let pageToken;
      do {
        const params = new URLSearchParams({ fields: "nextPageToken,permissions(id,type,role,emailAddress,deleted)" });
        if (pageToken) params.set("pageToken", pageToken);
        const page = await call(`${API}/files/${encodeURIComponent(id)}/permissions?${params}`);
        out.push(...(page.permissions ?? []));
        pageToken = page.nextPageToken;
      } while (pageToken);
      return out;
    },

    /**
     * Resumable upload in chunks. A chunk that fails is resumed from the
     * offset Drive reports, so one dropped connection does not restart the file.
     */
    async uploadBuffer({ name, parentId, buffer, mimeType = "application/octet-stream", appProperties = {} }) {
      const start = await call(`${UPLOAD_API}/files?uploadType=resumable&fields=id`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Type": mimeType,
          "X-Upload-Content-Length": String(buffer.length),
        },
        body: JSON.stringify({ name, parents: [parentId], mimeType, appProperties }),
        expect: "response",
      });
      const session = start.headers.get("location");
      if (!session) throw new DriveError("Drive did not return an upload session", { code: "no_upload_session" });

      let offset = 0;
      let failures = 0;
      const total = buffer.length;
      while (true) {
        const end = Math.min(offset + chunkBytes, total);
        const chunk = buffer.subarray(offset, end);
        let res;
        try {
          res = await fetchImpl(session, {
            method: "PUT",
            headers: {
              "Content-Length": String(chunk.length),
              ...(total === 0 ? { "Content-Range": "bytes */0" } : { "Content-Range": `bytes ${offset}-${end - 1}/${total}` }),
            },
            body: chunk,
            signal: AbortSignal.timeout(300_000),
          });
        } catch {
          res = null;
        }
        if (res && (res.status === 200 || res.status === 201)) {
          const body = await res.json();
          return body.id;
        }
        if (res && res.status === 308) {
          offset = nextOffset(res.headers.get("range"));
          failures = 0;
          continue;
        }
        if (res && !retryable(res.status) && res.status !== 308) {
          throw new DriveError(`Drive upload failed: ${res.status}`, { status: res.status });
        }
        failures += 1;
        if (failures >= attempts) throw new DriveError("Drive upload kept failing", { code: "upload_failed" });
        await sleep(500 * 2 ** failures);
        // Ask Drive how much it already has, then resume from there.
        let status;
        try {
          status = await fetchImpl(session, {
            method: "PUT",
            headers: { "Content-Length": "0", "Content-Range": `bytes */${total}` },
            signal: AbortSignal.timeout(60_000),
          });
        } catch {
          status = null;
        }
        if (status && (status.status === 200 || status.status === 201)) return (await status.json()).id;
        if (status && status.status === 308) offset = nextOffset(status.headers.get("range"));
      }
    },

    /**
     * Verified only when size, md5Checksum and sha256Checksum all equal the
     * local values. Drive may fill the checksums a moment after the upload,
     * so it polls a few times before calling a missing checksum a failure.
     */
    async verify(id, local) {
      let last;
      for (let attempt = 1; attempt <= polls; attempt += 1) {
        last = await drive.getFile(id, "id,size,md5Checksum,sha256Checksum");
        const ready = last.md5Checksum && last.sha256Checksum && last.size !== undefined;
        if (ready) break;
        if (attempt < polls) await sleep(pollDelayMs);
      }
      const result = {
        size: Number(last?.size) === local.bytes,
        md5: last?.md5Checksum === local.md5,
        sha256: last?.sha256Checksum === local.sha256,
      };
      return { ok: result.size && result.md5 && result.sha256, ...result };
    },

    async setAppProperties(id, appProperties) {
      return call(`${API}/files/${encodeURIComponent(id)}?fields=id`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appProperties }),
      });
    },

    /** Trash, never delete. */
    async trash(id) {
      return call(`${API}/files/${encodeURIComponent(id)}?fields=id,trashed`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ trashed: true }),
      });
    },

    async download(id) {
      const res = await call(`${API}/files/${encodeURIComponent(id)}?alt=media`, { expect: "response" });
      return Buffer.from(await res.arrayBuffer());
    },
  };
  return drive;
}

/** Drive's 308 "Range: bytes=0-N" means it has N+1 bytes. No header means none. */
export function nextOffset(range) {
  const match = /bytes=0-(\d+)/.exec(String(range ?? ""));
  return match ? Number(match[1]) + 1 : 0;
}

/**
 * The sharing check (compensating control for plain files, spec A6): the
 * folder must have exactly one permission, the owner's. A link share
 * ("anyone"), a domain share or any other user fails the run.
 */
export function sharingProblems(permissions, { ownerEmail } = {}) {
  const problems = [];
  const active = permissions.filter((p) => !p.deleted);
  const owners = active.filter((p) => p.role === "owner");
  if (owners.length !== 1) problems.push(`expected exactly one owner, found ${owners.length}`);
  if (ownerEmail && owners[0] && String(owners[0].emailAddress ?? "").toLowerCase() !== ownerEmail.toLowerCase()) {
    problems.push("the owner is not the expected account");
  }
  const others = active.filter((p) => p.role !== "owner");
  if (others.length) {
    const kinds = [...new Set(others.map((p) => `${p.type}:${p.role}`))].sort();
    problems.push(`${others.length} extra permission(s) (${kinds.join(", ")})`);
  }
  return problems;
}

/** Tier for one run: monthly on the 1st, weekly on Sunday, else daily. On-demand runs are adhoc. */
export function tierFor(date, { scheduled = true } = {}) {
  if (!scheduled) return "adhoc";
  if (date.getUTCDate() === 1) return "monthly";
  if (date.getUTCDay() === 0) return "weekly";
  return "daily";
}

/**
 * Which files to trash. A file is trashed only when at least `keep` newer
 * VERIFIED copies of the same source and tier exist. Files without our tag,
 * or with an unknown tier, are never touched. Newer means a later run time
 * (appProperties.ts, ISO string), then a later createdTime.
 */
export function planRetention(files, keep = RETENTION) {
  const groups = new Map();
  for (const file of files) {
    const props = file.appProperties ?? {};
    if (props[APP_TAG.key] !== APP_TAG.value || !props.source || !props.tier) continue;
    if (!Object.hasOwn(keep, props.tier)) continue;
    const key = `${props.source}\u0000${props.tier}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(file);
  }
  const trash = [];
  for (const group of groups.values()) {
    const tier = group[0].appProperties.tier;
    const limit = keep[tier];
    const order = (f) => `${f.appProperties.ts ?? ""}\u0000${f.createdTime ?? ""}`;
    group.sort((a, b) => order(b).localeCompare(order(a)));
    let newerVerified = 0;
    for (const file of group) {
      if (newerVerified >= limit) trash.push(file);
      if (file.appProperties.verified === "1") newerVerified += 1;
    }
  }
  return trash;
}
