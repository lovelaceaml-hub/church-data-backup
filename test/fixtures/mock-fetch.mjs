// Preloaded with `node --import` into a child script under test. Replaces
// fetch so no request leaves the machine, records each request's method, URL
// and Authorization header (synthetic tokens only) to MOCK_FETCH_LOG, and
// answers every call with an empty 200 JSON body.
import fs from "node:fs";

const log = process.env.MOCK_FETCH_LOG;

globalThis.fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers ?? {});
  if (log) {
    fs.appendFileSync(
      log,
      `${JSON.stringify({ method: init.method ?? "GET", url: String(input), authorization: headers.get("authorization") })}\n`,
    );
  }
  return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
};
