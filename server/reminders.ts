import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { PluginNotifications } from "@getpaseo/plugin/server";
import {
  formatReminderLabel,
  parseReminder,
  taskDisplayTitle,
  type TodoItem,
} from "../shared/todo";
import {
  canonicalTodoPath,
  INBOX_FILE,
  parseItems,
  readText,
  resolveTodoTargets,
  writeText,
  type PaseoApi,
} from "./todo";

/** How long after the due moment a missed reminder may still fire (restart catch-up). */
export const REMINDER_GRACE_MS = 24 * 60 * 60 * 1000;
/** Fired markers older than this are forgotten so the state file stays small. */
export const STATE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const SCAN_INTERVAL_MS = 30_000;

const STATE_DIR = "todo-plugin";
const STATE_FILE = "reminders.json";
const TARGETS_FILE = "targets.json";

export type CachedReminderTarget = {
  label: string;
  path: string;
};

export type ReminderTargetsCache = {
  version: 1;
  projects: CachedReminderTarget[];
};

export type ReminderCandidate = {
  /** Stable identity: file path + due moment + full task text. */
  key: string;
  /** Task text without the `!…` token, for display. */
  title: string;
  dueAt: number;
  path: string;
  projectLabel: string;
};

export type ReminderScan = {
  /** Due now (or within the grace window) and never fired. */
  fire: ReminderCandidate[];
  /** Past the grace window; marked fired silently so they never notify. */
  expired: ReminderCandidate[];
};

export function reminderKey(path: string, dueAt: number, rawText: string): string {
  return `${path}|${dueAt}|${rawText}`;
}

/**
 * Decide what to notify about, given the parsed files. Pure: the scan loop,
 * persistence, and notification sending all live outside so this stays
 * unit-testable. Within one scan a duplicate key (two identical tasks) only
 * ever appears once in the output, so both copies are covered by the single
 * fired marker the sender writes.
 */
export function scanReminderCandidates(
  files: { label: string; path: string; items: TodoItem[] }[],
  fired: Readonly<Record<string, number>>,
  now: number,
  graceMs: number = REMINDER_GRACE_MS,
): ReminderScan {
  const fire: ReminderCandidate[] = [];
  const expired: ReminderCandidate[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    for (const item of file.items) {
      if (item.done) continue;
      const reminder = parseReminder(item.text);
      if (!reminder) continue;
      const key = reminderKey(file.path, reminder.dueAt, item.text);
      if (seen.has(key)) continue;
      seen.add(key);
      if (fired[key] !== undefined) continue;
      if (reminder.dueAt > now) continue;
      const candidate: ReminderCandidate = {
        key,
        title: taskDisplayTitle(item.text),
        dueAt: reminder.dueAt,
        path: file.path,
        projectLabel: file.label,
      };
      if (now - reminder.dueAt <= graceMs) fire.push(candidate);
      else expired.push(candidate);
    }
  }
  return { fire, expired };
}

export type ReminderState = { version: 1; fired: Record<string, number> };

/** Corrupt or missing state degrades to empty: the worst case is a re-fire within the grace window. */
export async function loadReminderState(statePath: string): Promise<ReminderState> {
  try {
    const parsed = JSON.parse(await readFile(statePath, "utf8")) as Partial<ReminderState>;
    if (parsed && typeof parsed.fired === "object" && parsed.fired !== null) {
      const fired: Record<string, number> = {};
      for (const [key, at] of Object.entries(parsed.fired)) {
        if (typeof at === "number" && Number.isFinite(at)) fired[key] = at;
      }
      return { version: 1, fired };
    }
  } catch {
    // Missing or unreadable: start fresh.
  }
  return { version: 1, fired: {} };
}

export async function saveReminderState(statePath: string, state: ReminderState): Promise<void> {
  await mkdir(dirname(statePath), { recursive: true });
  await writeText(statePath, `${JSON.stringify(state)}\n`);
}

/** Drop fired markers older than the retention window. */
export function pruneReminderState(state: ReminderState, now: number): boolean {
  let changed = false;
  for (const [key, at] of Object.entries(state.fired)) {
    if (now - at > STATE_RETENTION_MS) {
      delete state.fired[key];
      changed = true;
    }
  }
  return changed;
}

/** The notification `key` must be <= 128 chars; the state key embeds paths and task text. */
export function notificationKey(stateKey: string): string {
  const digest = createHash("sha256").update(stateKey).digest("hex").slice(0, 32);
  return `todo-reminder:${digest}`;
}

/** `3h` / `45m` / `2d` — the overdue suffix in notification bodies. */
export function formatOverdue(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${Math.max(minutes, 1)}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/**
 * One scan pass: load files, decide, send, persist. `send` abstracts the
 * notification API so tests can drive it; returning `false` (rate limited or
 * failed) leaves the key unfired so the next pass retries.
 */
export async function runReminderScan(deps: {
  files: { label: string; path: string; items: TodoItem[] }[];
  statePath: string;
  now: number;
  send: (candidate: ReminderCandidate) => Promise<boolean>;
}): Promise<{ fired: number; expired: number }> {
  const state = await loadReminderState(deps.statePath);
  const scan = scanReminderCandidates(deps.files, state.fired, deps.now);
  let changed = pruneReminderState(state, deps.now);
  // Expired candidates are marked fired first so a crash after the sends but
  // before this write can only re-fire within the grace window, never expire
  // a reminder that already notified.
  for (const candidate of scan.expired) {
    state.fired[candidate.key] = deps.now;
    changed = true;
  }
  let firedCount = 0;
  // Sequential sends: burst is rarely >1, and the rate limiter refills one
  // credit every 6 s, so backlogged reminders spread across scans by design.
  for (const candidate of scan.fire) {
    if (await deps.send(candidate)) {
      state.fired[candidate.key] = deps.now;
      firedCount += 1;
      changed = true;
    }
  }
  if (changed) await saveReminderState(deps.statePath, state);
  return { fired: firedCount, expired: scan.expired.length };
}

export function reminderBody(candidate: ReminderCandidate, now: number): string {
  const when = formatReminderLabel(candidate.dueAt, now);
  const overdue = now - candidate.dueAt;
  const suffix = overdue >= 60_000 ? ` · ${formatOverdue(overdue)} overdue` : "";
  return `${candidate.projectLabel} · ${when}${suffix}`;
}

export function extractCachedTargets(
  projects: readonly { label: string; path: string; canonicalPath: string }[],
  canonicalInboxPath: string,
): CachedReminderTarget[] {
  const ordered = [...projects].sort(
    (a, b) => a.path.localeCompare(b.path) || a.label.localeCompare(b.label),
  );
  const seen = new Set<string>([canonicalInboxPath]);
  const cached: CachedReminderTarget[] = [];
  for (const project of ordered) {
    if (seen.has(project.canonicalPath)) continue;
    seen.add(project.canonicalPath);
    cached.push({ label: project.label, path: project.path });
  }
  return cached;
}

function normalizeCachedTargets(projects: readonly CachedReminderTarget[]): CachedReminderTarget[] {
  return [...projects]
    .filter((entry) => entry.label.length > 0 && entry.path.length > 0)
    .sort((a, b) => a.path.localeCompare(b.path) || a.label.localeCompare(b.label));
}

function serializeNormalizedTargets(normalized: readonly CachedReminderTarget[]): string {
  return `${JSON.stringify({ version: 1, projects: [...normalized] } satisfies ReminderTargetsCache)}\n`;
}

/** Corrupt or missing cache degrades to empty: cold-start scans still cover Inbox. */
export async function loadReminderTargets(targetsPath: string): Promise<CachedReminderTarget[]> {
  try {
    const parsed = JSON.parse(await readFile(targetsPath, "utf8")) as Partial<ReminderTargetsCache>;
    if (parsed && Array.isArray(parsed.projects)) {
      const projects: CachedReminderTarget[] = [];
      for (const entry of parsed.projects) {
        if (
          entry &&
          typeof entry.label === "string" &&
          entry.label.length > 0 &&
          typeof entry.path === "string" &&
          entry.path.length > 0
        ) {
          projects.push({ label: entry.label, path: entry.path });
        }
      }
      return projects;
    }
  } catch {
    // Missing or unreadable: start with empty cache.
  }
  return [];
}

export async function saveReminderTargets(
  targetsPath: string,
  projects: readonly CachedReminderTarget[],
): Promise<void> {
  await mkdir(dirname(targetsPath), { recursive: true });
  await writeText(targetsPath, serializeNormalizedTargets(normalizeCachedTargets(projects)));
}

let targetSyncQueue: Promise<unknown> = Promise.resolve();
let targetsRevisionCounter = 0;
const appliedTargetsRevision = new Map<string, number>();

/** Allocate a monotonically increasing snapshot revision before reading live project targets. */
export function nextReminderTargetsRevision(): number {
  targetsRevisionCounter += 1;
  return targetsRevisionCounter;
}

/**
 * Persist the known project targets only when they actually changed, serialized
 * so concurrent `listTodos` and scanner passes never interleave writes or let
 * an older snapshot overwrite a newer one.
 */
export function syncReminderTargets(
  targetsPath: string,
  projects: readonly CachedReminderTarget[],
  revision?: number,
): Promise<boolean> {
  const syncRevision = revision ?? nextReminderTargetsRevision();
  const pathKey = resolve(targetsPath);
  const run = targetSyncQueue.then(async () => {
    const lastApplied = appliedTargetsRevision.get(pathKey);
    if (lastApplied !== undefined && syncRevision < lastApplied) return false;
    try {
      const normalized = normalizeCachedTargets(projects);
      const next = serializeNormalizedTargets(normalized);
      const existing = await readText(targetsPath);
      if (existing === "" && normalized.length === 0) {
        appliedTargetsRevision.set(pathKey, syncRevision);
        return false;
      }
      if (existing === next) {
        appliedTargetsRevision.set(pathKey, syncRevision);
        return false;
      }
      await mkdir(dirname(targetsPath), { recursive: true });
      await writeText(targetsPath, next);
      appliedTargetsRevision.set(pathKey, syncRevision);
      return true;
    } catch (error) {
      console.error(`[todo] reminder targets cache write failed for ${targetsPath}`, error);
      return false;
    }
  });
  targetSyncQueue = run.catch(() => {});
  return run;
}

export async function collectTodoFiles(
  paseo: PaseoApi | null,
  options?: {
    targetsPath?: string;
    cachedTargets?: readonly CachedReminderTarget[];
  },
) {
  const paths = new Map<string, string>();
  const addFallbackTargets = async () => {
    paths.set(await canonicalTodoPath(INBOX_FILE), "Inbox");
    const cached =
      options?.cachedTargets ??
      (options?.targetsPath ? await loadReminderTargets(options.targetsPath) : []);
    for (const entry of cached) {
      try {
        const canonical = await canonicalTodoPath(entry.path);
        if (!paths.has(canonical)) paths.set(canonical, entry.label);
      } catch (error) {
        console.error(`[todo] reminder scan could not resolve cached path ${entry.path}`, error);
      }
    }
  };

  if (paseo) {
    let targets: Awaited<ReturnType<typeof resolveTodoTargets>> | null = null;
    const targetsRevision = options?.targetsPath ? nextReminderTargetsRevision() : undefined;
    try {
      targets = await resolveTodoTargets(paseo);
    } catch (error) {
      // Inbox and cached project reminders do not depend on live project
      // enumeration; a daemon API failure must not silence them.
      console.error("[todo] reminder scan could not list projects", error);
      await addFallbackTargets();
    }
    if (targets) {
      paths.set(targets.canonicalInboxPath, "Inbox");
      for (const project of targets.projects) {
        if (!paths.has(project.canonicalPath)) paths.set(project.canonicalPath, project.label);
      }
      if (options?.targetsPath) {
        await syncReminderTargets(
          options.targetsPath,
          extractCachedTargets(targets.projects, targets.canonicalInboxPath),
          targetsRevision,
        );
      }
    }
  } else {
    await addFallbackTargets();
  }

  const results = await Promise.all(
    [...paths.entries()].map(async ([path, label]) => {
      try {
        return { label, path, items: parseItems(await readText(path)) };
      } catch (error) {
        // One unreadable TODO.md must not silence every other reminder.
        console.error(`[todo] reminder scan could not read ${path}`, error);
        return null;
      }
    }),
  );
  return results.filter((file): file is NonNullable<typeof file> => file !== null);
}

export function defaultReminderStatePath(paseoHome: string): string {
  return join(paseoHome, STATE_DIR, STATE_FILE);
}

export function defaultReminderTargetsPath(paseoHome: string): string {
  return join(paseoHome, STATE_DIR, TARGETS_FILE);
}

export type ReminderScannerHandle = {
  /** Attach (or refresh) the Paseo API handle; the first attachment triggers an immediate live scan. */
  setPaseo(paseo: PaseoApi): void;
  stop(): Promise<void>;
};

/**
 * Periodic reminder scanner that starts immediately on plugin load: before a
 * `paseo` handle arrives from an RPC or hook, it scans Inbox plus any cached
 * project targets; once `setPaseo` attaches a live handle, it upgrades to live
 * project enumeration and refreshes the cache. Overlapping passes are
 * impossible (a pass must settle before the next starts), and every failure
 * only delays the next pass by one interval.
 */
export function createReminderScanner(deps: {
  paseo?: PaseoApi | null;
  notifications: PluginNotifications;
  statePath: string;
  targetsPath?: string;
  intervalMs?: number;
  now?: () => number;
}): ReminderScannerHandle {
  const intervalMs = deps.intervalMs ?? SCAN_INTERVAL_MS;
  const now = deps.now ?? (() => Date.now());
  let currentPaseo: PaseoApi | null = deps.paseo ?? null;
  let stopped = false;
  let rescanRequested = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const send = async (candidate: ReminderCandidate): Promise<boolean> => {
    if (stopped) return false;
    try {
      // API limits count UTF-16 units; do not leave a split surrogate pair.
      const result = await deps.notifications.send({
        title: candidate.title.slice(0, 160).replace(/[\uD800-\uDBFF]$/, ""),
        body: reminderBody(candidate, now()).slice(0, 500).replace(/[\uD800-\uDBFF]$/, ""),
        key: notificationKey(candidate.key),
        open: { type: "screen", screenId: "todos" },
      });
      return result.status !== "rate_limited";
    } catch (error) {
      console.error(`[todo] reminder notification failed for ${candidate.path}`, error);
      return false;
    }
  };

  const pass = async () => {
    if (stopped) return;
    try {
      const files = await collectTodoFiles(currentPaseo, { targetsPath: deps.targetsPath });
      if (stopped) return;
      await runReminderScan({ files, statePath: deps.statePath, now: now(), send });
    } catch (error) {
      console.error("[todo] reminder scan failed", error);
    }
  };

  const runLoop = async () => {
    await pass();
    while (rescanRequested && !stopped) {
      rescanRequested = false;
      await pass();
    }
    if (!stopped) {
      timer = setTimeout(() => {
        timer = null;
        pending = runLoop();
      }, intervalMs);
    }
  };

  let pending = runLoop();

  return {
    setPaseo(paseo: PaseoApi) {
      const wasNull = currentPaseo === null;
      currentPaseo = paseo;
      if (!wasNull || stopped) return;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
        pending = runLoop();
      } else {
        rescanRequested = true;
      }
    },
    stop() {
      stopped = true;
      rescanRequested = false;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      return pending;
    },
  };
}

export function startReminderScanner(deps: {
  paseo?: PaseoApi | null;
  notifications: PluginNotifications;
  statePath: string;
  targetsPath?: string;
  intervalMs?: number;
  now?: () => number;
}): () => Promise<void> {
  return createReminderScanner(deps).stop;
}
