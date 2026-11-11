/**
 * Reads every row and every table definition out of a Supabase Postgres
 * database, using postgres.js — already a dependency of three of Anthony's
 * projects, so this needs no Homebrew, no Docker and no pg_dump.
 *
 * Connections must use the *session pooler* host. The direct db.<ref>.supabase.co
 * host is IPv6-only, which works from some networks and not others and would
 * fail unpredictably under launchd.
 */
import postgres from "postgres";

/**
 * Schemas worth keeping.
 *
 * `auth` is included on purpose: it holds the user accounts, and losing it
 * means every member has to be re-invited even if their data survived.
 *
 * `vault` is excluded on purpose: it holds secrets in a form the database can
 * decrypt, and a backup is the wrong place for those. Everything else excluded
 * here is either Postgres' own bookkeeping or throwaway.
 */
const EXCLUDED_SCHEMAS = new Set([
  "pg_catalog",
  "information_schema",
  "pg_toast",
  "pg_temp_1",
  "pg_toast_temp_1",
  "vault", // secrets — never copied
  "extensions",
  "graphql",
  "graphql_public",
  "pgbouncer",
  "pgsodium",
  "pgsodium_masks",
  "net",
  "cron",
]);

/**
 * Mother's Love tables that hold only short-lived working state. Every other table in that
 * schema is kept, including any table added later. Since 2026-09-24 the campaign keeps every
 * recognition forever (mothers-love Plan 18), so its recognitions, hearts, moderation history
 * and admin records have to survive a lost database. Anthony's decision of 2026-11-11: back
 * them up with the rest of the church data. This replaces the rule of 2026-09-07, which kept
 * only daily_aggregates and settings because the content was temporary then.
 */
const MOTHERS_LOVE_THROWAWAY_TABLES = new Set([
  "idempotency_keys", // duplicate-send guards, cleared after 7 days
  "rate_limits", // request counters
  "display_events", // the TV's arrival queue, cleared after 7 days
  "display_sessions", // live TV session tokens, the same kind of state as auth.sessions
]);

/** Tables that are regenerated constantly and carry nothing worth restoring. */
function isThrowaway(schema, table) {
  if (schema === "mothers_love" && MOTHERS_LOVE_THROWAWAY_TABLES.has(table)) return true;
  if (schema === "realtime") return true; // daily message partitions
  if (schema === "storage" && table.startsWith("s3_multipart_uploads")) return true;
  if (schema === "auth" && ["refresh_tokens", "sessions", "flow_state", "one_time_tokens"].includes(table)) {
    // Live session state. Restoring it would resurrect stale logins; users just
    // sign in again. The accounts themselves (auth.users, auth.identities) are kept.
    return true;
  }
  return false;
}

/** Return whether a table's row contents are outside the backup policy. */
export function shouldSkipTableRows(schema, table) {
  return EXCLUDED_SCHEMAS.has(schema) || isThrowaway(schema, table);
}

export function connect(url) {
  return postgres(url, {
    max: 1,
    idle_timeout: 10,
    connect_timeout: 20,
    prepare: false, // required through the Supabase pooler
    ssl: "require", // never read member data over a clear-text connection (lv-zion-app enforces TLS)
    onnotice: () => {},
  });
}

export function hostStyle(url) {
  return new URL(url).hostname.includes("pooler") ? "pooler" : "direct";
}

/**
 * Full snapshot of one Postgres database: the rows, plus enough DDL to rebuild
 * the tables they go back into.
 *
 * The DDL half is not optional. The Academy Quiz depends on a view
 * (public.quiz_gen_log) that exists only in the live database and in no source
 * file, so "restore the rows into a schema rebuilt from the repo" would produce
 * a quiz app that cannot generate questions. Capturing definitions here means
 * the backup does not depend on the repo being complete.
 */
export async function dumpPostgres(sql) {
  const [{ role }] = await sql`select current_user as role`;

  const tableRows = await sql`
    select table_schema, table_name
    from information_schema.tables
    where table_type = 'BASE TABLE'
    order by table_schema, table_name`;

  const tables = {};
  const skipped = [];
  let rowTotal = 0;

  for (const { table_schema: schema, table_name: table } of tableRows) {
    if (shouldSkipTableRows(schema, table)) {
      skipped.push(`${schema}.${table}`);
      continue;
    }
    const key = `${schema}.${table}`;
    try {
      const rows = await sql`select * from ${sql(schema)}.${sql(table)}`;
      tables[key] = rows;
      rowTotal += rows.length;
    } catch (e) {
      // A table we cannot read is recorded as an explicit error inside the
      // backup rather than silently omitted, so verify() can surface it.
      tables[key] = { __error: `${e.code ?? e.name}: ${String(e.message).slice(0, 160)}` };
    }
  }

  // Column, key and default definitions, plus view bodies. Enough to rebuild.
  const columns = await sql`
    select table_schema, table_name, column_name, data_type, is_nullable,
           column_default, character_maximum_length, ordinal_position
    from information_schema.columns
    where table_schema not in ${sql([...EXCLUDED_SCHEMAS])}
    order by table_schema, table_name, ordinal_position`;

  const constraints = await sql`
    select tc.table_schema, tc.table_name, tc.constraint_name, tc.constraint_type,
           kcu.column_name
    from information_schema.table_constraints tc
    left join information_schema.key_column_usage kcu
      on tc.constraint_name = kcu.constraint_name and tc.table_schema = kcu.table_schema
    where tc.table_schema not in ${sql([...EXCLUDED_SCHEMAS])}
    order by tc.table_schema, tc.table_name, tc.constraint_name`;

  const views = await sql`
    select table_schema, table_name, view_definition
    from information_schema.views
    where table_schema not in ${sql([...EXCLUDED_SCHEMAS])}
    order by table_schema, table_name`;

  const sequences = await sql`
    select sequence_schema, sequence_name
    from information_schema.sequences
    where sequence_schema not in ${sql([...EXCLUDED_SCHEMAS])}
    order by sequence_schema, sequence_name`;

  return {
    readAs: role,
    tables,
    ddl: { columns, constraints, views, sequences },
    counts: { tables: Object.keys(tables).length, rows: rowTotal, skipped: skipped.length },
    skipped,
  };
}
