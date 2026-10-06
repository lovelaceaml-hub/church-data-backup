/**
 * Reads every document out of a Firestore database over the ordinary REST API.
 *
 * Why not a managed export: managed exports require billing to be enabled on
 * the Google account. Reading documents does not. The whole church dataset is
 * about a thousand documents, which is ~2% of the free daily read quota, so a
 * nightly full read costs nothing and needs no card on file.
 *
 * Auth, in order:
 *   1. FIRESTORE_ACCESS_TOKEN (the cloud job: a short-lived token minted by
 *      Workload Identity Federation for the read-only backup identity), or
 *      the Firestore emulator when FIRESTORE_EMULATOR_HOST is set.
 *   2. The Firebase CLI account already signed in on the Mac. Loaded lazily, so
 *      the cloud job never touches firebase-tools or a home folder.
 *
 * FIRESTORE_EMULATOR_HOST (host:port) points every call at a local emulator
 * instead of Google. The restore rehearsal uses it so a rehearsal never
 * writes into a live project.
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** The emulator accepts this fixed bearer token as an admin caller. */
export const EMULATOR_TOKEN = "owner";

export function emulatorHost(env = process.env) {
  const host = String(env.FIRESTORE_EMULATOR_HOST ?? "").trim();
  return host || null;
}

/** Base URL of the Firestore REST API: Google, or the local emulator. */
export function firestoreBase(env = process.env) {
  const host = emulatorHost(env);
  return host ? `http://${host}/v1` : "https://firestore.googleapis.com/v1";
}

export async function accessToken(env = process.env) {
  if (emulatorHost(env)) return EMULATOR_TOKEN;
  const fromEnv = String(env.FIRESTORE_ACCESS_TOKEN ?? "").trim();
  if (fromEnv) return fromEnv;

  const firebaseAuth = require("firebase-tools/lib/auth.js");
  const firebaseScopes = require("firebase-tools/lib/scopes.js");
  const account = firebaseAuth.getGlobalDefaultAccount();
  if (!account?.tokens?.refresh_token) {
    throw new Error("Firebase CLI credentials are missing — run: firebase login");
  }
  const refreshed = await firebaseAuth.getAccessToken(account.tokens.refresh_token, [firebaseScopes.CLOUD_PLATFORM]);
  if (typeof refreshed?.access_token !== "string") {
    throw new Error("Firebase CLI credentials returned no access token");
  }
  return refreshed.access_token;
}

async function api(url, token, body, fetchImpl = fetch) {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Firestore ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.json();
}

export const documentsRoot = (project) => `${firestoreBase()}/projects/${project}/databases/(default)/documents`;
const root = documentsRoot;

/**
 * Collection ids directly under a parent. Called for the database root and
 * again for every document.
 *
 * Today none of the four apps writes a subcollection — every path is a single
 * segment. We still descend, because "no nested data exists yet" is a fact
 * about today's code, and a backup that quietly stops being complete the first
 * time someone nests a write is worse than one that is slightly slower.
 */
async function collectionIds(parentUrl, token, fetchImpl = fetch) {
  const ids = [];
  let pageToken;
  do {
    const body = { pageSize: 100, ...(pageToken ? { pageToken } : {}) };
    const page = await api(`${parentUrl}:listCollectionIds`, token, body, fetchImpl);
    ids.push(...(page.collectionIds ?? []));
    pageToken = page.nextPageToken;
  } while (pageToken);
  return ids;
}

async function listDocuments(project, collectionPath, token, fetchImpl = fetch) {
  const docs = [];
  let pageToken;
  do {
    const url = new URL(`${root(project)}/${collectionPath}`);
    url.searchParams.set("pageSize", "300");
    // A document that exists only as the parent of a subcollection is
    // "missing": without this flag the walk would never descend into it.
    url.searchParams.set("showMissing", "true");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const res = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`Firestore ${res.status} listing ${collectionPath}`);
    const page = await res.json();
    docs.push(...(page.documents ?? []));
    pageToken = page.nextPageToken;
  } while (pageToken);
  return docs;
}

/**
 * Full snapshot of one project, keyed by collection path. Documents are stored
 * in Firestore's own typed-value wire format, which is what the import side
 * expects — no lossy conversion to plain JSON and back.
 */
export async function dumpFirestore(project, token, { fetchImpl = fetch } = {}) {
  const collections = {};
  let documents = 0;
  let subcollections = 0;

  const walk = async (parentPath) => {
    const parentUrl = parentPath ? `${root(project)}/${parentPath}` : root(project);
    for (const id of await collectionIds(parentUrl, token, fetchImpl)) {
      const collectionPath = parentPath ? `${parentPath}/${id}` : id;
      if (parentPath) subcollections += 1;
      const listed = await listDocuments(project, collectionPath, token, fetchImpl);
      // Missing parents have no createTime. They are walked for their
      // subcollections but are not documents, so they are not stored or counted.
      const docs = listed.filter((d) => d.createTime);
      collections[collectionPath] = docs.map((d) => ({
        name: d.name,
        fields: d.fields ?? {},
        createTime: d.createTime,
        updateTime: d.updateTime,
      }));
      documents += docs.length;
      for (const d of listed) {
        // d.name is the absolute resource path; the part after /documents/ is
        // what the REST API wants as a parent.
        const rel = d.name.split("/documents/")[1];
        if (rel) await walk(rel);
      }
    }
  };

  await walk("");
  return { project, collections, counts: { collections: Object.keys(collections).length, documents, subcollections } };
}
