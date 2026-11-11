import assert from "node:assert/strict";
import test from "node:test";

import { dumpPostgres, shouldSkipTableRows } from "../scripts/supabase.mjs";

function mockPostgres({ tables, rows }) {
  const calls = [];
  const rowSelects = [];

  function sql(strings, ...values) {
    if (!Array.isArray(strings) || !Object.hasOwn(strings, "raw")) {
      return { kind: "fragment", value: strings };
    }

    const text = strings.join(" ");
    calls.push({ text, values });

    if (text.includes("select current_user as role")) return [{ role: "synthetic-backup-role" }];
    if (text.includes("from information_schema.tables")) return tables;
    if (text.includes("select * from")) {
      const identifiers = values
        .filter((value) => value?.kind === "fragment" && typeof value.value === "string")
        .map((value) => value.value);
      const key = identifiers.join(".");
      rowSelects.push(key);
      if (!Object.hasOwn(rows, key)) {
        throw new Error(`Unexpected row query for ${key}`);
      }
      return rows[key];
    }

    if (
      text.includes("from information_schema.columns") ||
      text.includes("from information_schema.table_constraints") ||
      text.includes("from information_schema.views") ||
      text.includes("from information_schema.sequences")
    ) {
      return [];
    }

    throw new Error(`Unexpected SQL in test: ${text}`);
  }

  return { sql, calls, rowSelects };
}

test("campaign row policy keeps every lasting table and skips only short-lived state", async () => {
  const mock = mockPostgres({
    tables: [
      { table_schema: "auth", table_name: "users" },
      { table_schema: "auth", table_name: "sessions" },
      { table_schema: "public", table_name: "legacy_totals" },
      { table_schema: "mothers_love", table_name: "daily_aggregates" },
      { table_schema: "mothers_love", table_name: "settings" },
      { table_schema: "mothers_love", table_name: "recognitions" },
      { table_schema: "mothers_love", table_name: "recognition_reactions" },
      { table_schema: "mothers_love", table_name: "idempotency_keys" },
      { table_schema: "mothers_love", table_name: "display_events" },
    ],
    rows: {
      "auth.users": [{ id: "synthetic-user" }],
      "public.legacy_totals": [{ total: 4 }],
      "mothers_love.daily_aggregates": [{ total: 7 }],
      "mothers_love.settings": [{ mode: "normal" }],
      "mothers_love.recognitions": [{ id: "synthetic-1", recipient: "Synthetic Recipient" }, { id: "synthetic-2", recipient: "Synthetic Recipient" }],
      "mothers_love.recognition_reactions": [{ recognition_id: "synthetic-1", visitor_hash: "synthetic-hash" }],
    },
  });

  const snapshot = await dumpPostgres(mock.sql);

  assert.deepEqual(mock.rowSelects, [
    "auth.users",
    "public.legacy_totals",
    "mothers_love.daily_aggregates",
    "mothers_love.settings",
    "mothers_love.recognitions",
    "mothers_love.recognition_reactions",
  ]);
  assert.deepEqual(snapshot.tables["auth.users"], [{ id: "synthetic-user" }]);
  assert.deepEqual(snapshot.tables["public.legacy_totals"], [{ total: 4 }]);
  assert.deepEqual(snapshot.tables["mothers_love.daily_aggregates"], [{ total: 7 }]);
  assert.deepEqual(snapshot.tables["mothers_love.settings"], [{ mode: "normal" }]);
  assert.equal(snapshot.tables["mothers_love.recognitions"].length, 2);
  assert.equal(snapshot.tables["mothers_love.recognition_reactions"].length, 1);
  assert.equal(Object.hasOwn(snapshot.tables, "mothers_love.idempotency_keys"), false);
  assert.equal(Object.hasOwn(snapshot.tables, "mothers_love.display_events"), false);
  assert.ok(snapshot.skipped.includes("auth.sessions"));
  assert.ok(snapshot.skipped.includes("mothers_love.idempotency_keys"));
  assert.ok(snapshot.skipped.includes("mothers_love.display_events"));
  assert.equal(snapshot.counts.rows, 7);
});

test("row policy keeps the campaign's lasting tables, future ones included, and preserves existing policies", () => {
  for (const table of [
    "daily_aggregates", "settings", "recognitions", "recognition_expressions", "recognition_reactions",
    "recognitions_archive", "contribution_state", "admin_memberships", "admin_audit", "campaign_invitations",
    "devices", "color_polish_presentation", "color_polish_weekly_focus", "schema_migrations", "a_table_added_later",
  ]) {
    assert.equal(shouldSkipTableRows("mothers_love", table), false, table);
  }
  for (const table of ["idempotency_keys", "rate_limits", "display_events", "display_sessions"]) {
    assert.equal(shouldSkipTableRows("mothers_love", table), true, table);
  }
  // The short-lived names are skipped only in the campaign's own schema.
  assert.equal(shouldSkipTableRows("public", "rate_limits"), false);
  assert.equal(shouldSkipTableRows("public", "legacy_totals"), false);
  assert.equal(shouldSkipTableRows("auth", "users"), false);
  assert.equal(shouldSkipTableRows("auth", "sessions"), true);
});
