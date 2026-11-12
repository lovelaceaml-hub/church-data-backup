/**
 * pg_dump for the cloud church backup (spec P2-B section A3).
 *
 * The JSON snapshot (scripts/supabase.mjs) brings back rows but not a working
 * app: no functions, triggers, RLS policies, indexes, grants or cron jobs.
 * Two pg_dump files fix that:
 *
 *   <prefix>-app.dump      every app schema, schema plus data
 *   <prefix>-managed.dump  auth, storage and cron, data only (Supabase owns the DDL)
 *
 * pg_dump runs from the official postgres:17 image with Docker, so its major
 * version matches the server without any apt work. The run fails if the
 * image's pg_dump is older than the server.
 *
 * The schema lists are computed from the catalog at run time, so a new app
 * schema is picked up without a code change. The Mother's Love row rule
 * is the same one the JSON pass uses (shouldSkipTableRows).
 *
 * Portable: no HOME paths, no Drive mount, no Keychain. The connection string
 * only ever travels in an environment variable, never on a command line.
 */
import { spawn } from "node:child_process";
import path from "node:path";

import { shouldSkipTableRows } from "./supabase.mjs";

export const PG_IMAGE = process.env.CHURCH_BACKUP_PG_IMAGE || "postgres:17";

/** Supabase-managed and system schemas: never dumped with DDL. */
export const MANAGED_SCHEMAS = new Set([
  "information_schema",
  "auth",
  "storage",
  "realtime",
  "_realtime",
  "vault",
  "extensions",
  "graphql",
  "graphql_public",
  "pgbouncer",
  "pgsodium",
  "pgsodium_masks",
  "net",
  "cron",
  "supabase_functions",
  "_analytics",
]);

/** Managed schemas whose rows are kept (accounts, storage metadata, cron job definitions). */
export const MANAGED_DATA_SCHEMAS = ["auth", "storage", "cron"];

/**
 * Rows left out of the managed dump: live session state (restoring it would
 * resurrect stale logins), cron run logs, and the auth and storage services'
 * own migration bookkeeping (a new project's services write their own; the
 * Supabase CLI's data-only dump leaves these out for the same reason).
 */
export const MANAGED_DATA_EXCLUDED_TABLES = [
  "auth.sessions",
  "auth.refresh_tokens",
  "auth.flow_state",
  "auth.one_time_tokens",
  "auth.schema_migrations",
  "storage.migrations",
  "cron.job_run_details",
];

/**
 * Roles Supabase creates itself. Anything else is a custom role. pg_dump
 * cannot capture roles without superuser, so each custom role's definition is
 * recorded in the manifest instead (never a password; the catalog does not
 * expose one), and a restore recreates the roles before it loads the dumps.
 * The run fails red only when a custom role has no recorded definition.
 */
const BUILTIN_ROLES = new Set([
  "postgres",
  "anon",
  "authenticated",
  "authenticator",
  "service_role",
  "dashboard_user",
  "pgbouncer",
  "supabase_admin",
  "supabase_auth_admin",
  "supabase_storage_admin",
  "supabase_functions_admin",
  "supabase_realtime_admin",
  "supabase_replication_admin",
  "supabase_read_only_user",
  "supabase_etl_admin",
  "supabase_privileged_role",
  "cli_login_postgres",
]);

export function isManagedSchema(name) {
  return name.startsWith("pg_") || MANAGED_SCHEMAS.has(name);
}

/** Split schema names into app (dumped with DDL) and managed. */
export function classifySchemas(names) {
  const app = [];
  const managed = [];
  for (const name of [...names].sort()) (isManagedSchema(name) ? managed : app).push(name);
  return { app, managed };
}

export function isBuiltinRole(name) {
  return (
    BUILTIN_ROLES.has(name) ||
    name.startsWith("pg_") ||
    name.startsWith("supabase_") ||
    name.startsWith("pgsodium_")
  );
}

export function customRoles(roleNames) {
  return [...roleNames].filter((name) => !isBuiltinRole(name)).sort();
}

function quoteLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * The statements that recreate one custom role, from its pg_roles row and its
 * memberships. No password is ever part of it: a login role comes back unable
 * to sign in until its password is set again by hand. SUPERUSER is never
 * emitted (a hosted database cannot grant it).
 *
 *   role        { name, login, inherit, createrole, createdb, replication, bypassrls, connlimit, config }
 *   memberships [{ role, member }] rows of pg_auth_members by name
 */
export function roleDefinition(role, memberships = []) {
  const name = quoteIdent(role.name);
  const attributes = [
    role.login ? "LOGIN" : "NOLOGIN",
    role.inherit === false ? "NOINHERIT" : "INHERIT",
    role.createrole ? "CREATEROLE" : "NOCREATEROLE",
    role.createdb ? "CREATEDB" : "NOCREATEDB",
    role.replication ? "REPLICATION" : "NOREPLICATION",
    role.bypassrls ? "BYPASSRLS" : "NOBYPASSRLS",
  ];
  const limit = Number.isInteger(role.connlimit) && role.connlimit >= 0 ? ` CONNECTION LIMIT ${role.connlimit}` : "";
  const statements = [`CREATE ROLE ${name} WITH ${attributes.join(" ")}${limit}`];
  for (const setting of role.config ?? []) {
    const at = String(setting).indexOf("=");
    if (at <= 0) continue;
    const key = String(setting).slice(0, at);
    if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(key)) continue;
    statements.push(`ALTER ROLE ${name} SET ${key} TO ${quoteLiteral(String(setting).slice(at + 1))}`);
  }
  for (const membership of memberships) {
    if (membership.role !== role.name && membership.member !== role.name) continue;
    statements.push(`GRANT ${quoteIdent(membership.role)} TO ${quoteIdent(membership.member)}`);
  }
  return { name: role.name, login: Boolean(role.login), statements };
}

/**
 * The statements that bring recorded roles back, in a safe order: every
 * CREATE ROLE first, then settings and memberships, each statement once, so a
 * membership never names a role that does not exist yet.
 */
export function roleRestoreStatements(definitions) {
  const creates = definitions.map((definition) => definition.statements[0]).filter(Boolean);
  const rest = definitions.flatMap((definition) => definition.statements.slice(1));
  return [...new Set([...creates, ...rest])];
}

/** True when every custom role has a recorded definition. */
export function rolesAreRecorded(catalog) {
  const recorded = new Set((catalog.roleDefinitions ?? []).map((definition) => definition.name));
  return (catalog.customRoles ?? []).every((name) => recorded.has(name));
}

/** An exact pg_dump pattern for one identifier: double quoted, quotes doubled. */
export function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

export function tablePattern(schema, table) {
  return `${quoteIdent(schema)}.${quoteIdent(table)}`;
}

/**
 * Tables in app schemas whose rows stay out of the dump, by the same rule as
 * the JSON pass. Today that is the four short-lived mothers_love tables
 * (HANDOFF, 2026-11-11); every other app table keeps its rows.
 */
export function excludedAppTableData(tables, appSchemas) {
  const app = new Set(appSchemas);
  return tables
    .filter(({ schema, table }) => app.has(schema) && shouldSkipTableRows(schema, table))
    .map(({ schema, table }) => `${schema}.${table}`)
    .sort();
}

export function appDumpArgs({ appSchemas, excludeData, file }) {
  if (!appSchemas.length) throw new Error("no app schemas found in the catalog");
  return [
    "--format=custom",
    "--compress=9",
    "--quote-all-identifiers",
    "--no-publications",
    "--no-subscriptions",
    ...appSchemas.map((schema) => `--schema=${quoteIdent(schema)}`),
    ...excludeData.map((name) => {
      const [schema, ...rest] = name.split(".");
      return `--exclude-table-data=${tablePattern(schema, rest.join("."))}`;
    }),
    `--file=${file}`,
  ];
}

export function managedDumpArgs({ schemas, file }) {
  if (!schemas.length) throw new Error("none of auth, storage, cron exist");
  return [
    "--format=custom",
    "--compress=9",
    "--data-only",
    ...schemas.map((schema) => `--schema=${quoteIdent(schema)}`),
    ...MANAGED_DATA_EXCLUDED_TABLES.filter((name) => schemas.includes(name.split(".")[0])).map((name) => {
      const [schema, table] = name.split(".");
      return `--exclude-table-data=${tablePattern(schema, table)}`;
    }),
    `--file=${file}`,
  ];
}

/** "pg_dump (PostgreSQL) 17.6 (Debian 17.6-1.pgdg120+1)" -> 17 */
export function majorFromVersionString(text) {
  const match = /\(PostgreSQL\)\s+(\d+)(?:\.(\d+))?/.exec(String(text));
  if (!match) throw new Error("could not read the pg_dump version");
  return Number(match[1]);
}

/**
 * Refuse the connection strings that cannot work: the direct db.* host is
 * IPv6-only (the Actions runner has no IPv6), and the transaction pooler
 * (port 6543) cannot serve pg_dump.
 */
export function checkDumpUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("database URL is not a valid URL");
  }
  // A local database (tests, the rehearsal stack) is always allowed: it can
  // never be the live one.
  if (["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) return true;
  if (!parsed.hostname.includes("pooler")) {
    throw new Error("database URL is the direct db.* host; use the Session pooler string (port 5432)");
  }
  if (parsed.port === "6543") {
    throw new Error("database URL is the transaction pooler (6543); pg_dump needs the Session pooler (5432)");
  }
  return true;
}

/**
 * Catalog facts the manifest records and the rehearsal compares against.
 * Metadata only: names and counts, never a row.
 */
export async function readCatalog(sql) {
  const [{ n: serverVersionNum }] = await sql`select current_setting('server_version_num')::int as n`;
  const schemaRows = await sql`select nspname as name from pg_namespace order by 1`;
  const schemas = classifySchemas(schemaRows.map((row) => row.name));

  const tableRows = await sql`
    select n.nspname as schema, c.relname as table
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'p')
    order by 1, 2`;
  const tables = tableRows.map((row) => ({ schema: row.schema, table: row.table }));

  const perSchema = (rows) => Object.fromEntries(rows.map((row) => [row.schema, Number(row.n)]));

  const functions = perSchema(await sql`
    select n.nspname as schema, count(*)::int as n
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where not exists (
      select 1 from pg_depend d
      where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
    group by 1`);
  const triggers = perSchema(await sql`
    select n.nspname as schema, count(*)::int as n
    from pg_trigger t
    join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
    where not t.tgisinternal
    group by 1`);
  const policies = perSchema(await sql`
    select schemaname as schema, count(*)::int as n from pg_policies group by 1`);
  const indexes = perSchema(await sql`
    select schemaname as schema, count(*)::int as n from pg_indexes group by 1`);
  const views = perSchema(await sql`
    select n.nspname as schema, count(*)::int as n
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('v', 'm')
    group by 1`);
  const tablesPerSchema = {};
  for (const { schema } of tables) tablesPerSchema[schema] = (tablesPerSchema[schema] ?? 0) + 1;

  const extensions = (await sql`
    select e.extname as name, n.nspname as schema
    from pg_extension e join pg_namespace n on n.oid = e.extnamespace
    order by 1`).map((row) => ({ name: row.name, schema: row.schema }));

  let cronJobs = null;
  if (schemas.managed.includes("cron")) {
    try {
      [{ n: cronJobs }] = await sql`select count(*)::int as n from cron.job`;
    } catch {
      cronJobs = null;
    }
  }

  const roles = (await sql`select rolname as name from pg_roles order by 1`).map((row) => row.name);
  const custom = customRoles(roles);
  let roleDefinitions = [];
  if (custom.length) {
    // pg_roles never shows a password, so none can reach the manifest.
    const rows = await sql`
      select rolname as name, rolcanlogin as login, rolinherit as inherit, rolcreaterole as createrole,
             rolcreatedb as createdb, rolreplication as replication, rolbypassrls as bypassrls,
             rolconnlimit as connlimit, rolconfig as config
      from pg_roles where rolname = any(${custom}) order by 1`;
    const memberships = (await sql`
      select r.rolname as role, m.rolname as member
      from pg_auth_members am
      join pg_roles r on r.oid = am.roleid
      join pg_roles m on m.oid = am.member
      where r.rolname = any(${custom}) or m.rolname = any(${custom})
      order by 1, 2`).map((row) => ({ role: row.role, member: row.member }));
    roleDefinitions = rows.map((row) => roleDefinition(row, memberships));
  }

  // Triggers on Supabase-managed tables (for example an app trigger on
  // auth.users) are in neither dump: the app dump skips managed tables and the
  // managed dump is data only. Their definitions (DDL text, no data) go into
  // the manifest so a restore can put them back.
  const managedTriggers = (await sql`
    select n.nspname as schema, c.relname as table, t.tgname as name, pg_get_triggerdef(t.oid) as definition
    from pg_trigger t
    join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
    where not t.tgisinternal and n.nspname in ('auth', 'storage')
    order by 1, 2, 3`).map((row) => ({ schema: row.schema, table: row.table, name: row.name, definition: row.definition }));

  const pick = (counts, names) => Object.fromEntries(names.filter((name) => counts[name] !== undefined).map((name) => [name, counts[name]]));
  const sum = (counts) => Object.values(counts).reduce((a, b) => a + b, 0);
  const app = schemas.app;

  return {
    serverVersionNum: Number(serverVersionNum),
    serverMajor: Math.floor(Number(serverVersionNum) / 10000),
    schemas,
    tables,
    extensions,
    customRoles: custom,
    roleDefinitions,
    managedTriggers,
    counts: {
      tablesPerSchema,
      app: {
        tables: sum(pick(tablesPerSchema, app)),
        functions: sum(pick(functions, app)),
        triggers: sum(pick(triggers, app)),
        policies: sum(pick(policies, app)),
        indexes: sum(pick(indexes, app)),
        views: sum(pick(views, app)),
      },
      perSchema: { functions: pick(functions, app), triggers: pick(triggers, app), policies: pick(policies, app), indexes: pick(indexes, app), views: pick(views, app) },
      managed: {
        policies: sum(pick(policies, MANAGED_DATA_SCHEMAS)),
        triggers: sum(pick(triggers, MANAGED_DATA_SCHEMAS)),
      },
      cronJobs,
    },
  };
}

/** Run a command, collect output. The environment is passed by name only. */
export function runCommand(command, args, { env = process.env, spawnImpl = spawn, timeoutMs = 15 * 60_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawnImpl(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.stderr?.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: String(error.message) }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

/**
 * How a pg tool runs: in the postgres:17 image by default (the cloud job and
 * the rehearsal), or from a local bin folder when PG_LOCAL_BIN is set (tests
 * and a Mac with Postgres installed). Either way the database URL travels as
 * the env var PGDUMP_DB_URL and is expanded inside a shell, so it never
 * appears on a command line, in a process list or in a log.
 */
export function pgRunner({ outDir, image = PG_IMAGE, localBin = process.env.PG_LOCAL_BIN, run = runCommand } = {}) {
  const local = Boolean(localBin);
  const outPath = (file) => (local ? path.join(outDir, file) : `/out/${file}`);
  function argsFor(tool, toolArgs, { withDbUrl = false, readOnly = false, extraEnv = [] } = {}) {
    if (local) {
      const bin = path.join(localBin, tool);
      return withDbUrl
        ? { command: "sh", args: ["-c", 'exec "$0" --dbname="$PGDUMP_DB_URL" "$@"', bin, ...toolArgs] }
        : { command: bin, args: toolArgs };
    }
    const user = typeof process.getuid === "function" ? [`--user=${process.getuid()}:${process.getgid()}`] : [];
    const envFlags = [...(withDbUrl ? ["--env=PGDUMP_DB_URL"] : []), ...extraEnv.map((name) => `--env=${name}`)];
    const base = ["run", "--rm", "--network=host", ...user, `--volume=${outDir}:/out${readOnly ? ":ro" : ""}`, ...envFlags, image];
    return withDbUrl
      ? { command: "docker", args: [...base, "sh", "-c", `exec ${tool} --dbname="$PGDUMP_DB_URL" "$@"`, tool, ...toolArgs] }
      : { command: "docker", args: [...base, tool, ...toolArgs] };
  }
  return {
    local,
    outPath,
    argsFor,
    exec(tool, toolArgs, { dbUrl, env = process.env, readOnly = false, extraEnv = {} } = {}) {
      const { command, args } = argsFor(tool, toolArgs, { withDbUrl: Boolean(dbUrl), readOnly, extraEnv: Object.keys(extraEnv) });
      return run(command, args, { env: { ...env, ...extraEnv, ...(dbUrl ? { PGDUMP_DB_URL: dbUrl } : {}) } });
    },
  };
}

/** Redact anything URL-shaped with a password before a message can reach a log. */
export function redact(text) {
  return String(text).replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "postgresql://[redacted]");
}

export async function pgDumpMajor({ outDir, pg = pgRunner({ outDir }) } = {}) {
  const result = await pg.exec("pg_dump", ["--version"]);
  if (result.code !== 0) throw new Error(`pg_dump --version failed: ${redact(result.stderr).slice(0, 200)}`);
  return { major: majorFromVersionString(result.stdout), version: result.stdout.trim() };
}

/** Count the table-of-contents entries of a custom-format dump (proves it opens). */
export async function tocEntries({ pg, file }) {
  const result = await pg.exec("pg_restore", ["--list", pg.outPath(file)], { readOnly: true });
  if (result.code !== 0) throw new Error(`pg_restore --list failed for ${file}: ${redact(result.stderr).slice(0, 200)}`);
  return result.stdout.split("\n").filter((line) => line.trim() && !line.startsWith(";")).length;
}

/**
 * Take both dumps for one database into outDir.
 * Returns { pgDumpVersion, outputs: [{ file, kind, tocEntries, path }] }. Throws on any failure.
 */
export async function dumpDatabase({ dbUrl, outDir, prefix, catalog, pg = pgRunner({ outDir }), env = process.env }) {
  checkDumpUrl(dbUrl);
  if (!rolesAreRecorded(catalog)) {
    throw new Error(`custom database role(s) present (${catalog.customRoles.length}) without a recorded definition; pg_dump cannot capture roles, see docs/HANDOFF.md`);
  }
  const tool = await pgDumpMajor({ outDir, pg });
  if (tool.major < catalog.serverMajor) {
    throw new Error(`pg_dump ${tool.major} is older than the server (${catalog.serverMajor})`);
  }

  const outputs = [];
  const appFile = `${prefix}-app.dump`;
  const excludeData = excludedAppTableData(catalog.tables, catalog.schemas.app);
  const app = await pg.exec("pg_dump", appDumpArgs({ appSchemas: catalog.schemas.app, excludeData, file: pg.outPath(appFile) }), { dbUrl, env });
  if (app.code !== 0) throw new Error(`pg_dump (app schemas) failed: ${redact(app.stderr).slice(0, 300)}`);
  outputs.push({ file: appFile, kind: "app", excludedTableData: excludeData.length });

  const managedSchemas = MANAGED_DATA_SCHEMAS.filter((name) => catalog.schemas.managed.includes(name));
  const managedFile = `${prefix}-managed.dump`;
  const managed = await pg.exec("pg_dump", managedDumpArgs({ schemas: managedSchemas, file: pg.outPath(managedFile) }), { dbUrl, env });
  if (managed.code !== 0) throw new Error(`pg_dump (managed data) failed: ${redact(managed.stderr).slice(0, 300)}`);
  outputs.push({ file: managedFile, kind: "managed" });

  for (const output of outputs) output.tocEntries = await tocEntries({ pg, file: output.file });
  return { pgDumpVersion: tool.version, outputs: outputs.map((o) => ({ ...o, path: path.join(outDir, o.file) })) };
}
