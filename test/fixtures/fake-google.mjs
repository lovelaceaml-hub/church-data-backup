// An in-memory stand-in for the Google APIs the cloud job calls (OAuth token,
// Drive v3 with resumable upload, Firestore REST), plus the receipt endpoint
// and the ops beat. Synthetic data only; nothing leaves the process.
import { createHash } from "node:crypto";

export const RECEIPT_URL = "https://lvzion.example.test/api/internal/worship-backup-receipts";
export const BEAT_URL = "https://ops.example.test/functions/v1/beat";

export function createFakeGoogle({ firestore = {}, chunkFailures = 0, permissions = null, scope = "https://www.googleapis.com/auth/drive.file", corrupt = null } = {}) {
  const state = {
    files: new Map(),
    sessions: new Map(),
    receipts: [],
    beats: [],
    calls: [],
    authHeaders: new Set(),
    nextId: 1,
    chunkFailures,
    permissions,
  };
  const newId = () => `f${String(state.nextId++).padStart(4, "0")}`;
  const json = (body, status = 200, headers = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
  const pick = (file, fields) => {
    if (!fields) return file;
    const inner = /files\(([^)]*)\)/.exec(fields)?.[1] ?? fields;
    const names = inner.split(",").map((f) => f.trim());
    return Object.fromEntries(names.filter((n) => file[n] !== undefined).map((n) => [n, file[n]]));
  };
  function matches(file, q) {
    if (file.trashed && /trashed = false/.test(q)) return false;
    const parent = /'([^']+)' in parents/.exec(q)?.[1];
    if (parent && !(file.parents ?? []).includes(parent)) return false;
    const name = /name = '([^']+)'/.exec(q)?.[1];
    if (name && file.name !== name) return false;
    const mime = /mimeType = '([^']+)'/.exec(q)?.[1];
    if (mime && file.mimeType !== mime) return false;
    for (const [, key, value] of q.matchAll(/appProperties has \{ key='([^']+)' and value='([^']+)' \}/g)) {
      if (file.appProperties?.[key] !== value) return false;
    }
    return true;
  }
  function finish(session) {
    const id = newId();
    let bytes = Buffer.concat(session.chunks);
    if (corrupt && corrupt(session.meta.name)) bytes = Buffer.concat([bytes, Buffer.from("x")]);
    state.files.set(id, {
      id,
      name: session.meta.name,
      mimeType: session.meta.mimeType,
      parents: session.meta.parents,
      appProperties: { ...(session.meta.appProperties ?? {}) },
      createdTime: new Date(Date.now() + state.nextId).toISOString(),
      trashed: false,
      bytes,
      size: String(bytes.length),
      md5Checksum: createHash("md5").update(bytes).digest("hex"),
      sha256Checksum: createHash("sha256").update(bytes).digest("hex"),
    });
    return id;
  }

  async function fetchImpl(input, init = {}) {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers ?? {});
    state.calls.push(`${method} ${url.host}${url.pathname}`);
    if (headers.get("authorization")) state.authHeaders.add(headers.get("authorization"));

    if (url.href === "https://oauth2.googleapis.com/token") {
      return json({ access_token: "synthetic-drive-access", expires_in: 3599, scope, token_type: "Bearer" });
    }
    if (url.href === RECEIPT_URL) {
      state.receipts.push({ body: JSON.parse(init.body), idempotencyKey: headers.get("idempotency-key") });
      return json({ ok: true }, 201);
    }
    if (url.href === BEAT_URL) {
      state.beats.push({ body: JSON.parse(init.body), token: headers.get("x-ops-token") });
      return json({ ok: true });
    }
    if (url.host === "firestore.googleapis.com") {
      const m = /\/v1\/projects\/([^/]+)\/databases\/\(default\)\/documents(?:\/(.*))?$/.exec(url.pathname.replace(/:listCollectionIds$/, ""));
      const project = m?.[1];
      const rest = m?.[2] ?? "";
      const data = firestore[project] ?? {};
      if (url.pathname.endsWith(":listCollectionIds")) {
        const ids = rest
          ? Object.keys(data).filter((c) => c.startsWith(`${rest}/`) && c.split("/").length === rest.split("/").length + 1).map((c) => c.split("/").pop())
          : Object.keys(data).filter((c) => !c.includes("/"));
        return json({ collectionIds: ids });
      }
      const docs = (data[rest] ?? []).map((d) => ({
        name: `projects/${project}/databases/(default)/documents/${rest}/${d.id}`,
        fields: d.fields,
        createTime: "2026-10-01T00:00:00.000000Z",
        updateTime: "2026-10-01T00:00:00.000000Z",
      }));
      return json({ documents: docs });
    }
    if (url.host === "www.googleapis.com" && url.pathname === "/upload/drive/v3/files" && method === "POST") {
      const session = `https://www.googleapis.com/upload/session/${newId()}`;
      state.sessions.set(session, { meta: JSON.parse(init.body), chunks: [], received: 0, total: Number(headers.get("x-upload-content-length")) });
      return new Response(null, { status: 200, headers: { Location: session } });
    }
    if (url.host === "www.googleapis.com" && url.pathname.startsWith("/upload/session/")) {
      const session = state.sessions.get(url.href);
      const range = headers.get("content-range") ?? "";
      if (/^bytes \*\//.test(range)) {
        if (session.received >= session.total) return json({ id: finish(session) }, 200);
        return new Response(null, { status: 308, headers: session.received ? { Range: `bytes=0-${session.received - 1}` } : {} });
      }
      if (state.chunkFailures > 0) {
        state.chunkFailures -= 1;
        return new Response("busy", { status: 503 });
      }
      const [, from, to] = /bytes (\d+)-(\d+)\//.exec(range);
      const body = Buffer.from(init.body);
      if (Number(from) !== session.received) return new Response(null, { status: 308, headers: { Range: `bytes=0-${session.received - 1}` } });
      session.chunks.push(body);
      session.received = Number(to) + 1;
      if (session.received >= session.total) return json({ id: finish(session) }, 200);
      return new Response(null, { status: 308, headers: { Range: `bytes=0-${session.received - 1}` } });
    }
    if (url.host === "www.googleapis.com" && url.pathname.startsWith("/drive/v3/files")) {
      const parts = url.pathname.split("/").slice(4); // after /drive/v3/files
      const id = parts[0] ? decodeURIComponent(parts[0]) : null;
      if (!id && method === "GET") {
        const q = url.searchParams.get("q") ?? "";
        const files = [...state.files.values()].filter((f) => matches(f, q)).map((f) => pick(f, url.searchParams.get("fields")));
        return json({ files });
      }
      if (!id && method === "POST") {
        const meta = JSON.parse(init.body);
        const fid = newId();
        state.files.set(fid, { id: fid, name: meta.name, mimeType: meta.mimeType, parents: meta.parents ?? ["root"], appProperties: meta.appProperties ?? {}, trashed: false, createdTime: new Date().toISOString() });
        return json({ id: fid, name: meta.name });
      }
      const file = state.files.get(id);
      if (!file) return json({ error: { code: 404, errors: [{ reason: "notFound" }] } }, 404);
      if (parts[1] === "permissions") {
        return json({ permissions: state.permissions ?? [{ id: "owner1", type: "user", role: "owner", emailAddress: "owner@example.test" }] });
      }
      if (method === "PATCH") {
        const patch = JSON.parse(init.body);
        if (patch.appProperties) Object.assign(file.appProperties, patch.appProperties);
        if (patch.trashed) file.trashed = true;
        return json({ id: file.id, trashed: file.trashed });
      }
      if (url.searchParams.get("alt") === "media") return new Response(file.bytes, { status: 200 });
      return json(pick(file, url.searchParams.get("fields")));
    }
    return json({ error: "unexpected call in fake" }, 599);
  }

  return { state, fetchImpl };
}
