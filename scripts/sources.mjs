/**
 * The church sources, shared by the Mac church job (scripts/backup.mjs) and
 * the cloud job (scripts/cloud-backup.mjs) so the two can never drift.
 * Portable: plain data, nothing evaluated from the environment.
 */

export const FIRESTORE_PROJECTS = [
  { project: "lv-zion-duties", app: "Worship duties + New Song" },
  { project: "lv-wm-prayer", app: "Morning Prayer Gathering" },
  { project: "lvz-rooms", app: "Study Rooms" },
  { project: "lvz-tours-2026", app: "Exhibition Tours" },
];

/**
 * Postgres sources of the cloud job. `env` names the GitHub Actions secret
 * holding the Session pooler connection string. A required source that is not
 * configured turns the run red; an optional one is skipped with a log line
 * (supabase-lvzion: the new LV Zion app, from the day its project exists,
 * spec P2-B section F).
 */
export const CLOUD_POSTGRES_SOURCES = [
  {
    name: "supabase-preaching",
    ref: "cvuwdlmlukepwfffpgdu",
    app: "LV Zion app + LV Mission + Mother's Love + Bible Study Tracker + Academy Quiz",
    env: "SUPABASE_DB_URL_PREACHING",
    required: true,
    receipt: true,
  },
  {
    name: "supabase-lvzion",
    ref: "xccetvzppouwrlsmiapt", // project lv-zion-app, created 2026-10-07 (LV Zion App plan, Section 1)
    app: "New LV Zion app",
    env: "SUPABASE_DB_URL_LVZION",
    required: false,
    receipt: false,
  },
];

/**
 * What the Mac church job backs up (CHURCH_BACKUP_SOURCES or the local config
 * file, see backup.mjs):
 *   all         Firestore + Supabase + Personal Plaud (default, today)
 *   plaud-only  Personal Plaud only; Firestore and Supabase are the cloud
 *               job's from cutover day.
 */
export const MAC_SOURCE_MODES = new Set(["all", "plaud-only"]);

/**
 * Resolve the Mac church job's source mode. CHURCH_BACKUP_SOURCES wins; then
 * `config.local.json` at the repository root ({"sources": "plaud-only"}),
 * which is gitignored so a git pull or scripts/install.sh never resets it.
 * Anything unreadable or unknown falls back to "all" (backing up more is the
 * safe direction) and reports an error so the night shows red.
 */
export function resolveMacSourceMode({ env = process.env, configPath, readFile } = {}) {
  const fromEnv = String(env.CHURCH_BACKUP_SOURCES ?? "").trim();
  if (fromEnv) {
    return MAC_SOURCE_MODES.has(fromEnv)
      ? { mode: fromEnv, from: "env" }
      : { mode: "all", from: "env", error: `unknown CHURCH_BACKUP_SOURCES value "${fromEnv.slice(0, 20)}"` };
  }
  if (!configPath || !readFile) return { mode: "all", from: "default" };
  let raw;
  try {
    raw = readFile(configPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { mode: "all", from: "default" };
    return { mode: "all", from: "config", error: "config.local.json is unreadable" };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { mode: "all", from: "config", error: "config.local.json is not valid JSON" };
  }
  const value = parsed?.sources === undefined ? "all" : String(parsed.sources);
  return MAC_SOURCE_MODES.has(value)
    ? { mode: value, from: "config" }
    : { mode: "all", from: "config", error: `unknown "sources" value in config.local.json` };
}
