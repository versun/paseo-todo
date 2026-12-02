import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
  type PaseoApi,
} from "./todo";

/** How long after the due moment a missed reminder may still fire (restart catch-up). */
export const REMINDER_GRACE_MS = 24 * 60 * 60 * 1000;
/** Fired markers older than this are forgotten so the state file stays small. */
export const STATE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const SCAN_INTERVAL_MS = 30_000;

const STATE_DIR = "todo-plugin";
const STATE_FILE = "reminders.json";

export type ReminderCandidate = {
  /** Stable identity: file path + due moment + full task text. */
  key: string;
  /** Task text without the `!…` token, for display. */
  title: string;
  /** The full task line as written, token included. */
  rawText: string;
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
        rawText: item.text,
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
  await writeFile(statePath, `${JSON.stringify(state)}\n`, "utf8");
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
    if (state.fired[candidate.key] !== undefined) continue;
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

export async function collectTodoFiles(paseo: PaseoApi) {
  const paths = new Map<string, string>();
  try {
    const targets = await resolveTodoTargets(paseo);
    paths.set(targets.canonicalInboxPath, "Inbox");
    for (const project of targets.projects) {
      if (!paths.has(project.canonicalPath)) paths.set(project.canonicalPath, project.label);
    }
  } catch (error) {
    // Inbox reminders do not depend on project enumeration; a daemon API
    // failure must not silence them too.
    console.error("[todo] reminder scan could not list projects", error);
    paths.set(await canonicalTodoPath(INBOX_FILE), "Inbox");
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

/**
 * Periodic reminder scanner. The daemon subprocess is long-lived, so a plain
 * interval works; the state file makes fires survive reloads and restarts.
 * Overlapping passes are impossible (a pass must settle before the next
 * starts), and every failure only delays the next pass by one interval.
 */
export function startReminderScanner(deps: {
  paseo: PaseoApi;
  notifications: PluginNotifications;
  statePath: string;
  intervalMs?: number;
  now?: () => number;
}): () => void {
  const intervalMs = deps.intervalMs ?? SCAN_INTERVAL_MS;
  const now = deps.now ?? (() => Date.now());
  let stopped = false;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const send = async (candidate: ReminderCandidate): Promise<boolean> => {
    try {
      const result = await deps.notifications.send({
        title: candidate.title,
        body: reminderBody(candidate, now()),
        key: notificationKey(candidate.key),
        open: { type: "screen", screenId: "todos" },
      });
      if (result.status === "rate_limited") return false;
      return true;
    } catch (error) {
      console.error(`[todo] reminder notification failed for ${candidate.path}`, error);
      return false;
    }
  };

  const pass = async () => {
    if (stopped || running) return;
    running = true;
    try {
      const files = await collectTodoFiles(deps.paseo);
      await runReminderScan({ files, statePath: deps.statePath, now: now(), send });
    } catch (error) {
      console.error("[todo] reminder scan failed", error);
    } finally {
      running = false;
      if (!stopped) timer = setTimeout(() => void pass(), intervalMs);
    }
  };

  void pass();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
