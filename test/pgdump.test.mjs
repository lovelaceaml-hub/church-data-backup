import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  appDumpArgs,
  checkDumpUrl,
  classifySchemas,
  customRoles,
  roleDefinition,
  roleRestoreStatements,
  rolesAreRecorded,
  dumpDatabase,
  excludedAppTableData,
  majorFromVersionString,
  managedDumpArgs,
  pgRunner,
  redact,
} from "../scripts/pgdump.mjs";

const SECRET_URL = "postgresql://postgres.abcdefgh:synthetic-password@aws-0-us-west-1.pooler.supabase.com:5432/postgres";

test("schemas split into app (dumped with DDL) and Supabase-managed, computed from the catalog", () => {
  const { app, managed } = classifySchemas([
    "public", "mission", "quiz", "mothers_love", "partner_internal", "supabase_migrations", "private_backup_20260901",
    "auth", "storage", "cron", "vault", "extensions", "graphql", "graphql_public", "pgbouncer", "realtime", "_realtime",
    "net", "supabase_functions", "_analytics", "pg_catalog", "pg_toast", "information_schema", "pgsodium", "pgsodium_masks",
  ]);
  assert.deepEqual(app, ["mission", "mothers_love", "partner_internal", "private_backup_20260901", "public", "quiz", "supabase_migrations"]);
  assert.ok(managed.includes("auth") && managed.includes("vault") && managed.includes("pg_toast"));
});

test("the Mother's Love rule is the JSON pass's own: only its short-lived tables lose their rows", () => {
  const tables = [
    { schema: "mothers_love", table: "daily_aggregates" },
    { schema: "mothers_love", table: "settings" },
    { schema: "mothers_love", table: "recognitions" },
    { schema: "mothers_love", table: "recognition_reactions" },
    { schema: "mothers_love", table: "idempotency_keys" },
    { schema: "mothers_love", table: "display_sessions" },
    { schema: "public", table: "songs" },
    { schema: "auth", table: "sessions" },
  ];
  assert.deepEqual(excludedAppTableData(tables, ["mothers_love", "public"]), ["mothers_love.display_sessions", "mothers_love.idempotency_keys"]);
});

test("dump arguments quote every identifier and carry no connection string", () => {
  const args = appDumpArgs({ appSchemas: ["public", "odd\"name"], excludeData: ["mothers_love.display_sessions"], file: "/out/a.dump" });
  assert.ok(args.includes('--schema="public"'));
  assert.ok(args.includes('--schema="odd""name"'));
  assert.ok(args.includes('--exclude-table-data="mothers_love"."display_sessions"'));
  assert.ok(args.includes("--format=custom") && args.includes("--quote-all-identifiers") && args.includes("--no-publications"));
  const managed = managedDumpArgs({ schemas: ["auth", "storage", "cron"], file: "/out/m.dump" });
  assert.ok(managed.includes("--data-only"));
  for (const t of ['"auth"."sessions"', '"auth"."refresh_tokens"', '"auth"."schema_migrations"', '"storage"."migrations"', '"cron"."job_run_details"']) {
    assert.ok(managed.includes(`--exclude-table-data=${t}`), t);
  }
  assert.ok(!managed.some((a) => a.includes("vault")));
  assert.throws(() => appDumpArgs({ appSchemas: [], excludeData: [], file: "x" }), /no app schemas/);
});

test("only the Session pooler (or a local test database) is accepted", () => {
  assert.equal(checkDumpUrl(SECRET_URL), true);
  assert.throws(() => checkDumpUrl("postgresql://postgres:pw@db.abcdefgh.supabase.co:5432/postgres"), /direct db/);
  assert.throws(() => checkDumpUrl("postgresql://postgres:pw@aws-0-us-west-1.pooler.supabase.com:6543/postgres"), /transaction pooler/);
  assert.equal(checkDumpUrl("postgresql://postgres@127.0.0.1:5999/x"), true);
  assert.throws(() => checkDumpUrl("not a url"), /not a valid URL/);
});

test("custom roles are detected; Supabase's own roles are not", () => {
  assert.deepEqual(customRoles(["postgres", "anon", "authenticated", "service_role", "authenticator", "supabase_admin", "pg_read_all_data", "pgsodium_keyiduser", "reporting"]), ["reporting"]);
});

test("pg_dump version strings parse to a major version", () => {
  assert.equal(majorFromVersionString("pg_dump (PostgreSQL) 17.6 (Debian 17.6-1.pgdg120+1)"), 17);
  assert.equal(majorFromVersionString("pg_dump (PostgreSQL) 16.10"), 16);
  assert.throws(() => majorFromVersionString("garbage"), /could not read/);
});

test("the database URL reaches docker only as a named environment variable", () => {
  const calls = [];
  const pg = pgRunner({ outDir: "/tmp/x", localBin: "", run: async (command, args, options) => { calls.push({ command, args, options }); return { code: 0, stdout: "", stderr: "" }; } });
  pg.exec("pg_dump", ["--format=custom"], { dbUrl: SECRET_URL, env: {} });
  const [call] = calls;
  assert.equal(call.command, "docker");
  assert.ok(call.args.includes("--env=PGDUMP_DB_URL"));
  assert.ok(call.args.includes("--network=host"));
  assert.ok(!call.args.join(" ").includes("synthetic-password"));
  assert.equal(call.options.env.PGDUMP_DB_URL, SECRET_URL);
  assert.ok(call.args.some((a) => a.includes('--dbname="$PGDUMP_DB_URL"')));
});

test("redact removes connection strings from any message", () => {
  assert.equal(redact(`could not connect to ${SECRET_URL} now`), "could not connect to postgresql://[redacted] now");
});

function fakeRun({ major = 17, failApp = false } = {}) {
  const calls = [];
  const run = async (command, args, options) => {
    calls.push({ command, args, env: options?.env ?? {} });
    const joined = args.join(" ");
    if (joined.includes("--version")) return { code: 0, stdout: `pg_dump (PostgreSQL) ${major}.6\n`, stderr: "" };
    if (joined.includes("--list")) return { code: 0, stdout: "; header\n1; 2615 1 SCHEMA - public\n2; 1259 2 TABLE public songs\n", stderr: "" };
    if (failApp && joined.includes("--quote-all-identifiers")) return { code: 1, stdout: "", stderr: `pg_dump: error: connection to ${SECRET_URL} failed` };
    return { code: 0, stdout: "", stderr: "" };
  };
  return { run, calls };
}

const CATALOG = {
  serverMajor: 17,
  customRoles: [],
  schemas: { app: ["mothers_love", "public"], managed: ["auth", "cron", "storage", "vault"] },
  tables: [{ schema: "mothers_love", table: "display_sessions" }, { schema: "public", table: "songs" }],
};

test("dumpDatabase takes the app and managed dumps and counts their entries", async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "pgdump-test-"));
  const { run, calls } = fakeRun();
  const result = await dumpDatabase({ dbUrl: SECRET_URL, outDir, prefix: "2026-10-06T1023Z-supabase-preaching", catalog: CATALOG, pg: pgRunner({ outDir, localBin: "", run }), env: {} });
  assert.deepEqual(result.outputs.map((o) => [o.kind, o.file, o.tocEntries]), [
    ["app", "2026-10-06T1023Z-supabase-preaching-app.dump", 2],
    ["managed", "2026-10-06T1023Z-supabase-preaching-managed.dump", 2],
  ]);
  assert.equal(result.outputs[0].excludedTableData, 1);
  for (const call of calls) assert.ok(!call.args.join(" ").includes("synthetic-password"));
  fs.rmSync(outDir, { recursive: true, force: true });
});

test("dumpDatabase refuses an older pg_dump, custom roles, and redacts a failure", async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "pgdump-test-"));
  await assert.rejects(dumpDatabase({ dbUrl: SECRET_URL, outDir, prefix: "p", catalog: CATALOG, pg: pgRunner({ outDir, localBin: "", run: fakeRun({ major: 16 }).run }) }), /older than the server/);
  await assert.rejects(dumpDatabase({ dbUrl: SECRET_URL, outDir, prefix: "p", catalog: { ...CATALOG, customRoles: ["reporting"] }, pg: pgRunner({ outDir, localBin: "", run: fakeRun().run }) }), /custom database role/);
  // A custom role whose definition is recorded no longer stops the dump.
  const recorded = { ...CATALOG, customRoles: ["reporting"], roleDefinitions: [roleDefinition({ name: "reporting", login: false })] };
  const withRole = await dumpDatabase({ dbUrl: SECRET_URL, outDir, prefix: "r", catalog: recorded, pg: pgRunner({ outDir, localBin: "", run: fakeRun().run }), env: {} });
  assert.equal(withRole.outputs.length, 2);
  await assert.rejects(dumpDatabase({ dbUrl: SECRET_URL, outDir, prefix: "p", catalog: CATALOG, pg: pgRunner({ outDir, localBin: "", run: fakeRun({ failApp: true }).run }) }), (error) => {
    assert.match(error.message, /\[redacted\]/);
    assert.doesNotMatch(error.message, /synthetic-password/);
    return true;
  });
  fs.rmSync(outDir, { recursive: true, force: true });
});

test("a custom role is recorded as statements that recreate it, never with a password", () => {
  const memberships = [
    { role: "reporting", member: "authenticator" },
    { role: "pg_read_all_data", member: "reporting" },
    { role: "service_role", member: "postgres" },
  ];
  const login = roleDefinition({ name: "app_runtime", login: true, inherit: true, createrole: false, createdb: false, replication: false, bypassrls: false, connlimit: 20, config: ["statement_timeout=8s", "search_path=\"$user\", public", "bad key=1"] }, memberships);
  assert.deepEqual(login, {
    name: "app_runtime",
    login: true,
    statements: [
      'CREATE ROLE "app_runtime" WITH LOGIN INHERIT NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 20',
      `ALTER ROLE "app_runtime" SET statement_timeout TO '8s'`,
      `ALTER ROLE "app_runtime" SET search_path TO '"$user", public'`,
    ],
  });
  const group = roleDefinition({ name: 'odd"name', login: false, inherit: false, connlimit: -1, config: null }, memberships);
  assert.deepEqual(group.statements, ['CREATE ROLE "odd""name" WITH NOLOGIN NOINHERIT NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS']);
  const reporting = roleDefinition({ name: "reporting", login: false }, memberships);
  assert.deepEqual(reporting.statements.slice(1), ['GRANT "reporting" TO "authenticator"', 'GRANT "pg_read_all_data" TO "reporting"']);
  for (const definition of [login, group, reporting]) {
    for (const statement of definition.statements) assert.doesNotMatch(statement, /PASSWORD|SUPERUSER/i);
  }
});

test("roles are recreated before their settings and memberships, each statement once", () => {
  const a = { name: "a", statements: ['CREATE ROLE "a" WITH NOLOGIN', 'GRANT "b" TO "a"'] };
  const b = { name: "b", statements: ['CREATE ROLE "b" WITH NOLOGIN', 'GRANT "b" TO "a"', `ALTER ROLE "b" SET x TO '1'`] };
  assert.deepEqual(roleRestoreStatements([a, b]), ['CREATE ROLE "a" WITH NOLOGIN', 'CREATE ROLE "b" WITH NOLOGIN', 'GRANT "b" TO "a"', `ALTER ROLE "b" SET x TO '1'`]);
  assert.deepEqual(roleRestoreStatements([]), []);
});

test("a run is refused only when a custom role has no recorded definition", () => {
  assert.equal(rolesAreRecorded({ customRoles: [] }), true);
  assert.equal(rolesAreRecorded({ customRoles: ["reporting"] }), false);
  assert.equal(rolesAreRecorded({ customRoles: ["reporting"], roleDefinitions: [{ name: "other", statements: [] }] }), false);
  assert.equal(rolesAreRecorded({ customRoles: ["reporting"], roleDefinitions: [{ name: "reporting", statements: [] }] }), true);
});
