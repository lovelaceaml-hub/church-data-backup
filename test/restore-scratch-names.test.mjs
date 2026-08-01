import assert from "node:assert/strict";
import test from "node:test";
import { rehearsalColumnNames, rehearsalTableName } from "../scripts/lib.mjs";

test("scratch-table names fit PostgreSQL and preserve distinct long source names", () => {
  const revision = "private_backup_pre_016_20260729.partner_availability_template_revisions";
  const confirmation = "private_backup_pre_016_20260729.partner_availability_template_confirmations";

  const revisionName = rehearsalTableName(revision);
  const confirmationName = rehearsalTableName(confirmation);

  assert.ok(Buffer.byteLength(revisionName, "utf8") <= 63);
  assert.ok(Buffer.byteLength(confirmationName, "utf8") <= 63);
  assert.notEqual(revisionName, confirmationName);
  assert.equal(rehearsalTableName(revision), revisionName);
});

test("empty tables use captured DDL columns in a restore rehearsal", () => {
  const source = "public.rooms_reservations";
  const columns = rehearsalColumnNames(source, [], [
    { table_schema: "public", table_name: "rooms_reservations", column_name: "id" },
    { table_schema: "public", table_name: "rooms_reservations", column_name: "status" },
    { table_schema: "public", table_name: "rooms_resource_units", column_name: "id" },
  ]);

  assert.deepEqual(columns, ["id", "status"]);
});
