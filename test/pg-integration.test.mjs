// End to end against a throwaway local Postgres cluster with synthetic,
// Supabase-shaped data: the real JSON pass, the real catalog queries, the real
// pg_dump and pg_restore, the cloud job (Drive and Firestore faked), the fetch
// step and the restore rehearsal. Opt-in, because it needs Postgres binaries:
//
//   CHURCH_BACKUP_PG_TESTS=1 PG_LOCAL_BIN=/usr/lib/postgresql/16/bin npm run test:pg
//
// It creates its own cluster in a temp folder and never connects anywhere else.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// Must come before anything that loads scripts/lib.mjs (restore.mjs, spawned below).
import "./_isolate.mjs";

import { runCloudBackup, readPostgres } from "../scripts/cloud-backup.mjs";
import { dumpDatabase, pgRunner } from "../scripts/pgdump.mjs";
import { fetchRun, rehearseJson, rehearsePostgres } from "../scripts/rehearse-cloud.mjs";
import { connect } from "../scripts/supabase.mjs";
import { createFakeGoogle } from "./fixtures/fake-google.mjs";

const BIN = process.env.PG_LOCAL_BIN;
const enabled = process.env.CHURCH_BACKUP_PG_TESTS === "1" && BIN && fs.existsSync(path.join(BIN, "initdb"));

async function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function asOwner() {
  // initdb refuses to run as root; use an ordinary account when the suite runs as root.
  if (process.getuid?.() !== 0) return {};
  for (const name of ["claude", "nobody", "postgres"]) {
    try {
      const uid = Number(execFileSync("id", ["-u", name], { encoding: "utf8" }).trim());
      const gid = Number(execFileSync("id", ["-g", name], { encoding: "utf8" }).trim());
      return { uid, gid };
    } catch {
      /* try the next */
    }
  }
  return {};
}

const SEED = `
create role anon nologin; create role authenticated nologin; create role service_role nologin;
create schema auth;
create table auth.users (id int primary key, email text);
create table auth.identities (id int primary key, user_id int references auth.users(id));
create table auth.sessions (id int primary key);
create table auth.schema_migrations (version text primary key);
create schema storage;
create table storage.buckets (id text primary key);
create table storage.objects (id int primary key);
create table storage.migrations (id int primary key);
create schema cron;
create table cron.job (jobid bigint primary key, schedule text, command text, active boolean default true);
create table cron.job_run_details (runid int primary key);
create schema vault; create table vault.secrets (id int, secret text);
create schema extensions;
create schema mothers_love;
create table mothers_love.display_sessions (id int primary key, name text);
create table mothers_love.daily_aggregates (day date primary key, n int);
create table mothers_love.settings (k text primary key, v text);
create schema quiz; create table quiz.questions (id int primary key, body text);
create schema supabase_migrations; create table supabase_migrations.schema_migrations (version text primary key);
create table public.songs (id serial primary key, title text, updated_at timestamptz);
create index songs_title_idx on public.songs (title);
alter table public.songs enable row level security;
create policy songs_read on public.songs for select to anon using (true);
grant select on public.songs to anon;
create function public.touch() returns trigger language plpgsql as $$ begin new.updated_at := now(); return new; end $$;
create trigger songs_touch before update on public.songs for each row execute function public.touch();
create view public.song_titles as select title from public.songs;
create function public.handle_new_user() returns trigger language plpgsql as $$ begin return new; end $$;
`;
const MANAGED_DDL_ONLY = SEED.split("create schema mothers_love;")[0].replace(/create role[^\n]*\n/, "");
const SEED_ROWS = `
insert into auth.users values (1, 'one@example.test'), (2, 'two@example.test');
insert into auth.identities values (10, 1);
insert into auth.sessions values (1);
insert into auth.schema_migrations values ('20240101');
insert into storage.buckets values ('avatars');
insert into storage.migrations values (1);
insert into cron.job values (1, '*/5 * * * *', 'select 1', true), (2, '0 3 * * *', 'select 2', true);
insert into cron.job_run_details values (1);
insert into vault.secrets values (1, 'synthetic-vault-secret');
insert into mothers_love.display_sessions values (1, 'Synthetic Person');
insert into mothers_love.daily_aggregates values ('2026-10-01', 4);
insert into mothers_love.settings values ('k', 'v');
insert into quiz.questions values (1, 'q');
insert into supabase_migrations.schema_migrations values ('20260901');
insert into public.songs (title) values ('a'), ('b'), ('c');
create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user();
`;

test("pg_dump, the cloud job and the restore rehearsal agree end to end on a local cluster", { skip: !enabled && "set CHURCH_BACKUP_PG_TESTS=1 and PG_LOCAL_BIN" }, async (t) => {
  const owner = asOwner();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pg-it-"));
  fs.chmodSync(root, 0o777);
  const data = path.join(root, "data");
  const sockets = path.join(root, "sock");
  fs.mkdirSync(sockets, { mode: 0o777 });
  fs.chmodSync(sockets, 0o777);
  const init = spawnSync(path.join(BIN, "initdb"), ["-D", data, "-U", "postgres", "--auth=trust", "-E", "UTF8"], { ...owner, encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  const port = await freePort();
  const server = spawn(path.join(BIN, "postgres"), ["-D", data, "-p", String(port), "-k", sockets, "-c", "listen_addresses=127.0.0.1"], { ...owner, stdio: "ignore" });
  t.after(() => {
    server.kill("SIGINT");
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (let i = 0; i < 100; i += 1) {
    if (spawnSync(path.join(BIN, "pg_isready"), ["-h", "127.0.0.1", "-p", String(port)]).status === 0) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const url = (db) => `postgresql://postgres@127.0.0.1:${port}/${db}`;
  const admin = connect(url("postgres"));
  await admin.unsafe("create database livecopy");
  await admin.unsafe("create database rehearsal");
  await admin.end();

  const live = connect(url("livecopy"));
  await live.unsafe(SEED);
  await live.unsafe(SEED_ROWS);
  await live.end();
  const target = connect(url("rehearsal"));
  await target.unsafe(MANAGED_DDL_ONLY);
  await target.unsafe("insert into auth.schema_migrations values ('20240101'); insert into storage.migrations values (1);");
  await target.end();

  // Catalog facts.
  const { snapshot, catalog } = await readPostgres(url("livecopy"));
  assert.deepEqual(catalog.schemas.app, ["mothers_love", "public", "quiz", "supabase_migrations"]);
  assert.deepEqual(catalog.customRoles, []);
  assert.equal(catalog.counts.cronJobs, 2);
  assert.equal(catalog.counts.app.policies, 1);
  assert.equal(catalog.counts.app.triggers, 1);
  assert.equal(catalog.counts.app.functions, 2);
  assert.equal(catalog.managedTriggers.length, 1);
  assert.equal(snapshot.tables["mothers_love.display_sessions"], undefined, "JSON pass skips Mother's Love short-lived rows");

  // The cloud job with the real dumps.
  const fake = createFakeGoogle({ firestore: { "lvz-rooms": { rooms: [{ id: "r1", fields: {} }] } } });
  fake.state.files.set("f0000", { id: "f0000", mimeType: "application/vnd.google-apps.folder", parents: ["root"], appProperties: {}, trashed: false });
  const tmpRoot = fs.mkdtempSync(path.join(root, "runner-"));
  const env = {
    GDRIVE_CLIENT_ID: "i", GDRIVE_CLIENT_SECRET: "s", GDRIVE_REFRESH_TOKEN: "r", GDRIVE_FOLDER_ID: "f0000",
    FIRESTORE_ACCESS_TOKEN: "t", SUPABASE_DB_URL_PREACHING: url("livecopy"), GITHUB_EVENT_NAME: "schedule",
  };
  const backup = await runCloudBackup({
    env, argv: [], fetchImpl: fake.fetchImpl, log: () => {}, tmpRoot, sleep: async () => {}, driveOptions: { pollDelayMs: 0 },
    dumpDatabaseImpl: (args) => dumpDatabase({ ...args, pg: pgRunner({ outDir: args.outDir, localBin: BIN }) }),
  });
  assert.equal(backup.ok, true, backup.failures.join("; "));

  // Fetch, then check what the dumps hold.
  const dir = path.join(root, "rehearsal-files");
  const fetched = await fetchRun({ outDir: dir, env, fetchImpl: fake.fetchImpl, log: () => {} });
  assert.equal(fetched.ok, true);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  const list = (kind) => execFileSync(path.join(BIN, "pg_restore"), ["--list", path.join(dir, manifest.files.find((f) => f.source === `supabase-preaching-${kind}`).name)], { encoding: "utf8" });
  const appList = list("app");
  assert.match(appList, /TABLE DATA "?mothers_love"? "?daily_aggregates"?/);
  assert.match(appList, /TABLE DATA "?mothers_love"? "?settings"?/);
  assert.doesNotMatch(appList, /TABLE DATA "?mothers_love"? "?display_sessions"?/);
  assert.match(appList, /POLICY "?public"? "?songs"? "?songs_read"?/);
  assert.doesNotMatch(appList, /vault/);
  const managedList = list("managed");
  assert.match(managedList, /TABLE DATA "?auth"? "?users"?/);
  assert.match(managedList, /TABLE DATA "?cron"? "?job"? /);
  for (const gone of ["sessions", "schema_migrations", "job_run_details"]) assert.doesNotMatch(managedList, new RegExp(`TABLE DATA "?\\w+"? "?${gone}"?`));
  assert.doesNotMatch(managedList, /vault/);

  // Rehearsal: everything comes back with equal counts; cron jobs are counted, never loaded.
  const pg = pgRunner({ outDir: dir, localBin: BIN });
  const rehearsal = await rehearsePostgres({ dir, dbUrl: url("rehearsal"), pg, log: () => {} });
  assert.equal(rehearsal.ok, true, JSON.stringify(rehearsal.results));
  assert.equal(rehearsal.results[0].cronJobs, 2);
  t.diagnostic(`rehearsal counts: ${JSON.stringify(rehearsal.results[0])}`);
  const check = connect(url("rehearsal"));
  const [{ n: jobs }] = await check`select count(*)::int as n from cron.job`;
  assert.equal(jobs, 0, "no cron job is ever loaded into the rehearsal database");
  await check.end();

  const tampered = await rehearsePostgres({ dir, dbUrl: url("rehearsal"), pg, selfTestMismatch: true, log: () => {} });
  assert.equal(tampered.ok, false, "a deliberately wrong expected count turns the rehearsal red");

  const json = rehearseJson({ dir, dbUrl: url("rehearsal"), log: () => {} });
  assert.equal(json.ok, true, JSON.stringify(json.results));
});
