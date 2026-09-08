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

test("campaign row policy keeps aggregates and settings while excluding private tables", async () => {
  const mock = mockPostgres({
    tables: [
      { table_schema: "auth", table_name: "users" },
      { table_schema: "auth", table_name: "sessions" },
      { table_schema: "public", table_name: "legacy_totals" },
      { table_schema: "mothers_love", table_name: "daily_aggregates" },
      { table_schema: "mothers_love", table_name: "settings" },
      { table_schema: "mothers_love", table_name: "recognitions" },
      { table_schema: "mothers_love", table_name: "submission_events" },
    ],
    rows: {
      "auth.users": [{ id: "synthetic-user" }],
      "public.legacy_totals": [{ total: 4 }],
      "mothers_love.daily_aggregates": [{ total: 7 }],
      "mothers_love.settings": [{ mode: "normal" }],
    },
  });

  const snapshot = await dumpPostgres(mock.sql);

  assert.deepEqual(mock.rowSelects, [
    "auth.users",
    "public.legacy_totals",
    "mothers_love.daily_aggregates",
    "mothers_love.settings",
  ]);
  assert.deepEqual(snapshot.tables["auth.users"], [{ id: "synthetic-user" }]);
  assert.deepEqual(snapshot.tables["public.legacy_totals"], [{ total: 4 }]);
  assert.deepEqual(snapshot.tables["mothers_love.daily_aggregates"], [{ total: 7 }]);
  assert.deepEqual(snapshot.tables["mothers_love.settings"], [{ mode: "normal" }]);
  assert.equal(Object.hasOwn(snapshot.tables, "mothers_love.recognitions"), false);
  assert.equal(Object.hasOwn(snapshot.tables, "mothers_love.submission_events"), false);
  assert.ok(snapshot.skipped.includes("auth.sessions"));
  assert.ok(snapshot.skipped.includes("mothers_love.recognitions"));
  assert.ok(snapshot.skipped.includes("mothers_love.submission_events"));
  assert.equal(snapshot.counts.rows, 4);
});

test("row policy is exact for the campaign namespace and preserves existing policies", () => {
  assert.equal(shouldSkipTableRows("mothers_love", "daily_aggregates"), false);
  assert.equal(shouldSkipTableRows("mothers_love", "settings"), false);
  assert.equal(shouldSkipTableRows("mothers_love", "settings_backup"), true);
  assert.equal(shouldSkipTableRows("mothers_love", "recognitions"), true);
  assert.equal(shouldSkipTableRows("public", "legacy_totals"), false);
  assert.equal(shouldSkipTableRows("auth", "users"), false);
  assert.equal(shouldSkipTableRows("auth", "sessions"), true);
});
