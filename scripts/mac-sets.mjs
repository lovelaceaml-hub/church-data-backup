/**
 * The Mac data backup catalog: every set, what it reads, and where it goes.
 *
 * Two destinations, and the routing rule that matters most (plan D2):
 *   - personal: My Drive/Automation/Backups/mac-data
 *   - work:     My Drive/Work/OptimuMedicine/Backups/mac-work-data
 * Anything that is, or might be, OptimuMedicine work goes ONLY to work. Mixed
 * sets (AI memories, chats, app configs that name work folders) count as work.
 * A set's `sensitivity` says why it is where it is; every "phi-work" or
 * "mixed" set must have destination "work", and tests enforce it.
 *
 * Sources are HOME-relative (MAC_BACKUP_HOME overrides HOME for tests). A
 * source is a path, a path with one-segment `*` globs, or { gitDirty: repo }
 * for the modified and untracked files of a repository.
 *
 * Routing changes from the plan's tables, all from the Lane 0 critique and a
 * counts-only marker scan on 2026-10-02 (no file names or contents printed):
 *   - ai-usage-db, the corrupt usage copy and orphan WAL files: work (finding 3)
 *   - codex-app-db: work (finding 12)
 *   - Automation/file-organizer: work-misc (finding 13)
 *   - .codex/config.toml and hooks.json (name work folders): ai-memory (work)
 *   - Library/LaunchAgents, LinkRouter, PlaudTranscribe, personal-flow/bench
 *     (each had OptimuMedicine markers): work-misc
 *   - Automation/fleet-status.json and fleet-ping-state.json (name work
 *     jobs): work-misc; the Projects index's uncommitted docs (14 of 93
 *     mention OptimuMedicine) and that repo's unpushed code: ai-memory and
 *     om-git (work); ai-usage-dashboard code: om-git (it classifies work
 *     sessions)
 *   - the Codex worktree of NEW OPTIMUMEDICINE (.codex/worktrees/69d3): work,
 *     captured through the work repo's git set (missing-set list)
 *   - om-history now includes Notes (Lane 0 missing-set list)
 * Answers (Build log, 2026-10-02): Q3 and Q5 are "no", so those sets are not
 * built. Q1 (all Plaud recordings to one Drive folder) is Personal Plaud's own
 * audio-offsite feature (Section 9), not a set here.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REAL_HOME = os.homedir();

function storagePath(name, fallback) {
  const config = process.env.ANTHONY_STORAGE_CONFIG ?? path.join(REAL_HOME, "Projects", "docs", "STORAGE-PATHS.json");
  try {
    return JSON.parse(fs.readFileSync(config, "utf8"))?.[name] || fallback;
  } catch {
    return fallback;
  }
}

export const MAC_HOME = process.env.MAC_BACKUP_HOME ?? REAL_HOME;
/**
 * Test hooks (MAC_BACKUP_TEST_*) are honoured only when the job runs against
 * a synthetic home, never against Anthony's real one (Section 5 review).
 */
export const TEST_MODE = MAC_HOME !== REAL_HOME;
export const MAC_BACKUP_DIR = process.env.MAC_BACKUP_DIR ?? path.join(REAL_HOME, "Backups", "mac-data");
export const MAC_OFFSITE_ROOT = process.env.MAC_BACKUP_OFFSITE_ROOT ?? storagePath(
  "googleDriveMyDrive",
  path.join(REAL_HOME, "Google Drive", "My Drive"),
);
export const MAC_HEARTBEAT = process.env.MAC_BACKUP_HEARTBEAT ?? path.join(REAL_HOME, "Automation", "heartbeats.jsonl");
export const MAC_LOCK_FILE = process.env.MAC_BACKUP_LOCK_FILE ?? path.join(REAL_HOME, "Backups", "church-data", ".backup.lock");
export const MAC_JOB = "mac-data-backup";

export const PERSONAL_OFFSITE_REL = path.join("Automation", "Backups", "mac-data");
export const WORK_OFFSITE_REL = path.join("Work", "OptimuMedicine", "Backups", "mac-work-data");

export const DESTINATIONS = {
  personal: {
    name: "personal",
    localDir: path.join(MAC_BACKUP_DIR, "personal"),
    offsiteRoot: MAC_OFFSITE_ROOT,
    offsiteDir: process.env.MAC_BACKUP_PERSONAL_OFFSITE ?? path.join(MAC_OFFSITE_ROOT, PERSONAL_OFFSITE_REL),
    ledgerPath: path.join(MAC_BACKUP_DIR, "personal", ".offsite-verified.json"),
  },
  work: {
    name: "work",
    localDir: path.join(MAC_BACKUP_DIR, "work"),
    offsiteRoot: MAC_OFFSITE_ROOT,
    offsiteDir: process.env.MAC_BACKUP_WORK_OFFSITE ?? path.join(MAC_OFFSITE_ROOT, WORK_OFFSITE_REL),
    ledgerPath: path.join(MAC_BACKUP_DIR, "work", ".offsite-verified.json"),
  },
};

export const SENSITIVITIES = ["personal", "church", "mixed", "phi-work"];
export const WORK_SENSITIVITIES = new Set(["mixed", "phi-work"]);

const OM = "Projects/NEW OPTIMUMEDICINE";
const OM_ARCHIVES = [`${OM}/Insurance Payment Archive`, `${OM}/HSMA Remit Project`, `${OM}/Reports Project/workbooks`];
const OM_RCM = "OM - Revenue Cycle Management";
const SHIELD = "Library/Application Support/Browser Shield";

function set(fields) {
  return {
    compress: false,
    exclude: [],
    sources: [],
    partitionBy: null,
    sqlite: null,
    git: null,
    mirror: null,
    enabledBy: null,
    static: false,
    opaque: false,
    rawSqlite: false,
    keepRegenerable: [],
    allowSecrets: [],
    markerAllowlist: [],
    ...fields,
  };
}

const CATALOG = [
  // ------------------------------------------------------------- personal
  set({
    name: "app-state",
    destination: "personal",
    kind: "tar",
    cadence: "nightly",
    compress: true,
    sensitivity: "church",
    sources: [
      "Projects/my-memo-automation/companion/data",
      "Projects/docs-scout/data/state",
      "Projects/docs-scout/data/ledger",
      "Projects/docs-scout/data/guide-inbox",
      "Projects/docs-scout/data/guide-build",
      "Projects/docs-scout/data/video-queue",
      "tools/church-announcements/state.json",
      "tools/church-announcements/pending.json",
      "tools/church-announcements/pending.json.bak-*",
      "tools/church-announcements/forwarding.json",
      "tools/church-announcements/summary-state.json",
      "tools/church-announcements/posts",
      "tools/church-announcements/attachments",
      "tools/song-ingest/state.json",
      "Automation/alerts",
      "Automation/heartbeats.jsonl",
      ".waple-to-music/state.json",
      "Library/Application Support/wmc-pull/copied.json",
      "Library/Scripts",
      "LV Zion App/Accounts and Sign-in Plan.md",
      "Projects/logs",
    ],
  }),
  set({
    name: "preaching-companion-db",
    destination: "personal",
    kind: "sqlite",
    cadence: "nightly",
    sensitivity: "church",
    sqlite: { db: "Projects/.runtime/preaching-companion-pilot/data/private-pilot.sqlite" },
  }),
  set({
    name: "personal-flow-db",
    destination: "personal",
    kind: "sqlite",
    cadence: "nightly",
    sensitivity: "personal",
    sqlite: { db: ".personal-flow/personal-flow.db" },
  }),
  set({
    name: "exhibition-panels",
    destination: "personal",
    kind: "tar",
    cadence: "nightly",
    sensitivity: "church",
    sources: ["Projects/deliverables/exhibition-panels"],
  }),
  set({
    name: "browser-shield-db",
    destination: "personal",
    kind: "sqlite",
    cadence: "weekly",
    sensitivity: "personal",
    sqlite: { db: `${SHIELD}/emergency-archive.sqlite3`, lock: `${SHIELD}/emergency-archive.sqlite3.lock` },
  }),
  set({
    name: "browser-shield-state",
    destination: "personal",
    kind: "tar",
    cadence: "weekly",
    compress: true,
    sensitivity: "personal",
    sources: [`${SHIELD}/rebuild-ledger.json`, `${SHIELD}/reports`, `${SHIELD}/archive-reports`],
  }),
  set({
    name: "docs-scout-facts",
    destination: "personal",
    kind: "tar",
    cadence: "weekly",
    compress: true,
    sensitivity: "personal",
    sources: ["Projects/docs-scout/data/facts"],
  }),
  set({
    name: "small-files",
    destination: "personal",
    kind: "tar",
    cadence: "weekly",
    compress: true,
    sensitivity: "personal",
    sources: [
      "Projects/preaching/data",
      "Projects/Finances",
      "Projects/personal-flow/.quality-parity-state",
      "Projects/Archive/personal-appearance-guide/private",
      "Projects/Archive/preaching-curriculum/curriculum/word-packets",
      "Projects/worship-duty-app/worship-duties-commercial-poster-v2.jpg",
      "Projects/Archive/lv-zion-ecosystem/LV_Zion_Prototype_Preview.png",
      "Backups/family-budget-legacy-archive",
      "Library/Application Support/LeftBar/config.json",
      ".zprofile",
      ".zshrc",
      ".gitconfig",
      "skills-lock.json",
    ],
  }),
  set({
    name: "personal-archives",
    destination: "personal",
    kind: "tar",
    cadence: "weekly",
    static: true,
    compress: true,
    sensitivity: "personal",
    sources: ["Projects/mothers-love/docs/private", "Projects/Archive/worktree-snapshots-2026-09-30"],
  }),
  set({
    name: "exhibition-panel-2",
    destination: "personal",
    kind: "tar",
    cadence: "weekly",
    static: true,
    sensitivity: "church",
    sources: ["Projects/deliverables/exhibition-panel-2-concept"],
  }),
  set({
    name: "code-not-on-github",
    destination: "personal",
    kind: "git",
    cadence: "weekly",
    sensitivity: "personal",
    // Reviewed 2026-10-02: the only key-shaped text in these repos is the
    // worship duty app's Firebase web config, whose API key is public by
    // design (it ships in the app's pages and is restricted in Firebase).
    allowKeyShapesIn: [
      "Projects/worship-duty-app:firebase-config.js:google-api-key",
      "Projects/worship-duty-app:sw.js:google-api-key",
    ],
    git: {
      repos: [
        "Projects/worship-duty-app",
        "Projects/household-budget-dashboard",
        "Projects/preaching",
        "Projects/.runtime/preaching-companion-pilot",
        "Projects/mothers-love-world",
      ],
    },
  }),
  set({
    name: "media-libraries",
    destination: "personal",
    kind: "mirror",
    cadence: "weekly",
    sensitivity: "personal",
    sources: ["Pictures/AI Images", "Movies/AI Videos", "Music/AI Audio", ".codex/generated_images"],
    // Concept pictures of a work tool, named for it, so they fail this personal
    // set's work check (red every night since they appeared). work-misc backs them up.
    exclude: ["Pictures/AI Images/om-rcm-downloads-panel"],
    mirror: { settleHours: 24 },
  }),
  set({
    name: "concert-workspace",
    destination: "personal",
    kind: "mirror",
    cadence: "weekly",
    sensitivity: "church",
    sources: [".codex/.chatgpt-projects/g-p-6ab5d4a7ab28819189d64c4be4891daa"],
    mirror: { settleHours: 24 },
  }),
  set({
    name: "mlw-renders",
    destination: "personal",
    kind: "tar",
    cadence: "once",
    static: true,
    sensitivity: "church",
    enabledBy: "Q4",
    sources: [
      "Projects/mothers-love-world/lanes/concert-continuity",
      "Projects/mothers-love-world/lanes/concert-proof",
      "Projects/mothers-love-world/lanes/hosts",
      "Projects/mothers-love-world/lanes/heroes-pilot",
      "Projects/mothers-love-world/studio/renders",
      "Projects/mothers-love-world/studio/models/raw",
    ],
  }),

  // ----------------------------------------------------------------- work
  set({
    name: "om-workspace",
    destination: "work",
    kind: "tar",
    cadence: "nightly",
    compress: true,
    sensitivity: "phi-work",
    sources: [OM],
    // Four folders in the work project time out on every read (EDEADLK or
    // ETIMEDOUT, measured 2026-10-02): leftover cloud placeholders nothing on
    // this Mac can open. Up to four are tolerated; a fifth fails the set.
    placeholderAllowance: 4,
    exclude: [
      `${OM}/.git`,
      `${OM}/Reference Documents/MP Cloud Help Center`,
      ...OM_ARCHIVES,
    ],
  }),
  set({
    name: "om-git",
    destination: "work",
    kind: "git",
    cadence: "nightly",
    sensitivity: "phi-work",
    // The work repo's own worktrees are captured too, including the Codex
    // worktree under .codex/worktrees that holds edits found nowhere else.
    // The AI Project OS and Personal Flow repos joined on 2026-10-02: an
    // unpushed AI OS guide and a Personal Flow worktree checklist mention
    // OptimuMedicine work.
    git: {
      repos: [OM_RCM, OM, "Projects", "Projects/ai-usage-dashboard", "Projects/Archive/AI_Project_Operating_System"],
    },
  }),
  // Split out of om-git on 2026-11-03. Full history of all six repos no longer
  // fit the 512 MB limit on one snapshot, and this repo alone is about half of
  // it. Work destination for the same reason it was in om-git.
  set({
    name: "personal-flow-git",
    destination: "work",
    kind: "git",
    cadence: "weekly",
    sensitivity: "phi-work",
    git: {
      repos: ["Projects/personal-flow"],
    },
  }),
  set({
    name: "om-rcm-runs",
    destination: "work",
    kind: "tar",
    cadence: "nightly",
    compress: true,
    sensitivity: "phi-work",
    sources: [`${OM_RCM}/docs/runs`],
  }),
  set({
    name: "ai-memory",
    destination: "work",
    kind: "tar",
    cadence: "nightly",
    compress: true,
    sensitivity: "mixed",
    sources: [
      ".claude/projects/*/memory",
      ".claude/plans",
      ".claude/scheduled-tasks/om-reporting-next-plan",
      ".codex/memories",
      ".codex/memories_v2",
      ".codex/plans",
      ".codex/config.toml",
      ".codex/hooks.json",
      { gitDirty: "Projects" },
    ],
  }),
  set({
    name: "codex-app-db",
    destination: "work",
    kind: "sqlite",
    cadence: "nightly",
    sensitivity: "mixed",
    sqlite: { db: ".codex/sqlite/codex-dev.db" },
  }),
  set({
    name: "ai-usage-db",
    destination: "work",
    kind: "sqlite",
    cadence: "weekly",
    sensitivity: "mixed",
    sqlite: { db: "Projects/ai-usage-dashboard/data/usage.db" },
  }),
  set({
    name: "usage-archives",
    destination: "work",
    kind: "tar",
    cadence: "weekly",
    static: true,
    compress: true,
    // Deliberately raw: these are a corrupt copy and orphaned WAL files kept
    // as evidence, so they are archived byte for byte, not snapshotted.
    rawSqlite: true,
    sensitivity: "mixed",
    sources: [
      "Projects/ai-usage-dashboard/data/usage.db.corrupt-*",
      "Projects/ai-usage-dashboard/data/usage (*).db-wal",
      "Projects/ai-usage-dashboard/data/usage (*).db-shm",
    ],
  }),
  set({
    name: "om-archives",
    destination: "work",
    kind: "tar",
    cadence: "weekly",
    static: true,
    compress: true,
    sensitivity: "phi-work",
    sources: OM_ARCHIVES,
  }),
  set({
    name: "om-history",
    destination: "work",
    kind: "tar",
    cadence: "weekly",
    static: true,
    compress: true,
    // Anthony: "do not view the old project". Read by the walker and tar
    // only; nothing about it is ever printed except counts and bytes.
    opaque: true,
    sensitivity: "phi-work",
    sources: ["Projects/OptimuMedicine"],
  }),
  set({
    name: "work-misc",
    destination: "work",
    kind: "tar",
    cadence: "weekly",
    compress: true,
    sensitivity: "mixed",
    sources: [
      "Pictures/AI Images/om-rcm-downloads-panel",
      "Projects/personal-plaud/scripts/export_optimumedicine_notes.py",
      "Projects/personal-plaud/data/optimumedicine_scan.json",
      "Projects/personal-plaud/data/optimumedicine_scan.md",
      ".codex/.chatgpt-projects/g-p-6a7baaca6c6081918bf25b3b02c9d6ca",
      "Projects/the-room/data",
      "Library/Application Support/Anthony",
      "Automation/file-organizer",
      "Automation/fleet-status.json",
      "Automation/fleet-ping-state.json",
      "Projects/personal-flow/bench",
      "Library/LaunchAgents",
      "Library/Application Support/LinkRouter",
      "Library/Application Support/PlaudTranscribe",
    ],
    exclude: ["Projects/the-room/data/scratch", "Projects/the-room/data/launchd.log"],
  }),
  set({
    name: "ai-chat-history",
    destination: "work",
    kind: "tar",
    cadence: "weekly",
    compress: true,
    partitionBy: "mtime-month",
    sensitivity: "mixed",
    enabledBy: "Q2",
    sources: [
      "Claude Chat Archive",
      ".codex/sessions",
      ".codex/archived_sessions",
      ".codex/session_index.jsonl",
      ".gemini/antigravity/conversations",
      ".gemini/antigravity/brain",
      ".gemini/antigravity-backup",
    ],
  }),
  set({
    name: "personal-plaud-db",
    destination: "work",
    kind: "sqlite",
    cadence: "nightly",
    sensitivity: "phi-work",
    enabledBy: "Q6",
    sqlite: { db: "Projects/personal-plaud/data/personal-plaud.db" },
  }),
];

/**
 * The catalog. Tests of the whole nightly run may swap in a small synthetic
 * catalog through MAC_BACKUP_TEST_SETS (a JSON file of set fields); it is
 * only honoured when MAC_BACKUP_HOME also points away from the real home, so
 * it can never change what the real job backs up.
 */
function loadCatalog() {
  const file = process.env.MAC_BACKUP_TEST_SETS;
  if (!file || !TEST_MODE) return CATALOG;
  return JSON.parse(fs.readFileSync(file, "utf8")).map((fields) => set(fields));
}

export const SETS = loadCatalog();

/**
 * Answers that switch on an answer-gated set. Section 9 adds a key here (and
 * records it in the Build log) once a set has been rehearsed; until then the
 * set stays off. MAC_BACKUP_ENABLE="Q2,Q4" switches them on for one run.
 */
export const ENABLED_ANSWERS = new Set();

export function isEnabled(set, env = process.env) {
  if (!set.enabledBy) return true;
  const extra = String(env.MAC_BACKUP_ENABLE ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  return ENABLED_ANSWERS.has(set.enabledBy) || extra.includes(set.enabledBy);
}

export function setByName(name) {
  return SETS.find((item) => item.name === name);
}

/** The nearest existing ancestor, resolved through symlinks, plus the rest. */
function realpathLoose(target) {
  const missing = [];
  let current = path.resolve(target);
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...missing.reverse());
    } catch (error) {
      // Only a folder that does not exist yet may be resolved through its
      // parent; a permission error or a symlink loop refuses the write.
      if (error.code !== "ENOENT") {
        throw Object.assign(new Error(`cannot resolve the destination (${error.code})`), { code: "DESTINATION_REFUSED" });
      }
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Plan D2 as a runtime guard. A work set may only be written under
 * <Drive>/Work/OptimuMedicine; a personal set never under <Drive>/Work/.
 * Both are checked on the resolved path, so a symlink cannot route around it.
 */
export function assertDestinationAllowed(set, offsiteDir, offsiteRoot = MAC_OFFSITE_ROOT) {
  const root = realpathLoose(offsiteRoot);
  const target = realpathLoose(offsiteDir);
  const rel = path.relative(root, target);
  const parts = rel.split(path.sep);
  const inside = rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  const refuse = (why) => {
    const error = new Error(`refusing to write set ${set.name}: ${why}`);
    error.code = "DESTINATION_REFUSED";
    throw error;
  };
  if (!inside) refuse("destination is outside the Drive root");
  if (WORK_SENSITIVITIES.has(set.sensitivity) && set.destination !== "work") refuse(`a ${set.sensitivity} set must go to work`);
  if (set.destination === "work") {
    if (parts[0] !== "Work" || parts[1] !== "OptimuMedicine") refuse("a work set must stay under Work/OptimuMedicine");
  } else if (parts[0] !== "Automation" || parts[1] !== "Backups") {
    refuse("a personal set must stay under Automation/Backups");
  }
  return target;
}
