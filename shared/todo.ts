import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const todoItemSchema = z.object({
  index: z.number().int().nonnegative(),
  text: z.string(),
  done: z.boolean(),
  /** Extra notes for the task; stored as indented lines under it. */
  note: z.string(),
  /** Bound workspace id and display label, stored as a leading Markdown link in the note block. */
  workspaceId: z.string().nullable(),
  workspaceLabel: z.string().nullable(),
});

const todoFileSchema = z.object({
  /** `null` for the inbox ~/TODO.md. */
  projectId: z.string().nullable(),
  workspaceId: z.string().nullable(),
  label: z.string(),
  path: z.string(),
  canonicalPath: z.string(),
  items: z.array(todoItemSchema),
  /** Set when the file exists but could not be read; `items` is empty then. */
  error: z.string().optional(),
});

export type TodoItem = z.infer<typeof todoItemSchema>;
export type TodoFile = z.infer<typeof todoFileSchema>;
export type TodoListData = z.infer<typeof listTodos.output>;

/** Collapse any embedded line breaks so a task is always a single Markdown line. */
export function normalizeTaskText(text: string): string {
  return text.replace(/\s*[\r\n\u2028\u2029]+\s*/g, " ").trim();
}

/** Notes keep their line breaks; each line is written indented under the task. */
export function normalizeNoteText(text: string): string {
  return text
    .split(/\r\n|[\n\r\u2028\u2029]/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Files shown on the main TODO screen: the inbox list always, and only
 * projects that have at least one task. Taskless projects stay available as
 * add targets and reappear once their first task lands.
 */
export function visibleTodoFiles(data: TodoListData): TodoFile[] {
  return [
    data.inbox,
    ...data.projects.filter((file) => file.items.length > 0 || file.error !== undefined),
  ];
}

/**
 * Composer pills normally exist only while work is open. An already-open
 * popover is the exception: hiding the pill there makes the host close the
 * surface out from under the user when they complete the final task.
 */
export function composerPillPresentation(
  count: number,
  popoverOpen: boolean,
): { visible: boolean; label: string } {
  return {
    visible: count > 0 || popoverOpen,
    label: count > 0 ? `TODO · ${count}` : "TODO",
  };
}

export function pathFor(data: TodoListData, projectId: string | null): string | undefined {
  return projectId === null
    ? data.inbox.canonicalPath
    : (data.projects.find((file) => file.projectId === projectId)?.canonicalPath ??
        (data.homeProjectIds.includes(projectId) ? data.inbox.canonicalPath : undefined));
}

/** Returns `data` itself when no file changed, so no-ops keep query identity. */
function mapFiles(
  data: TodoListData,
  apply: (file: TodoFile) => TodoFile,
): TodoListData {
  const inbox = apply(data.inbox);
  const projects = data.projects.map(apply);
  if (inbox === data.inbox && projects.every((file, i) => file === data.projects[i])) {
    return data;
  }
  return { ...data, inbox, projects };
}

/** Apply an optimistic edit to the target file, and to any project sharing its path. */
export function updateFile(
  data: TodoListData | undefined,
  projectId: string | null,
  updater: (items: TodoItem[]) => TodoItem[],
): TodoListData | undefined {
  if (!data) return data;
  const path = pathFor(data, projectId);
  if (!path) return data;
  return mapFiles(data, (file) => {
    if (file.canonicalPath !== path) return file;
    const items = updater(file.items);
    const unchanged =
      items.length === file.items.length && items.every((item, index) => item === file.items[index]);
    if (unchanged) return file;
    return { ...file, items: items.map((item, index) => ({ ...item, index })) };
  });
}

/**
 * Optimistic counterpart of `todo.move`: relocate the item between two files
 * (or reorder inside one), mirroring the server's index adjustment and
 * clamping. No-ops and missing items leave the data untouched.
 */
export function moveInData(
  data: TodoListData | undefined,
  input: {
    projectId: string | null;
    index: number;
    /** Optional optimistic-side stale guard; RPC mutation inputs always carry it. */
    text?: string;
    toProjectId: string | null;
    toIndex: number;
  },
): TodoListData | undefined {
  if (!data) return data;
  const fromPath = pathFor(data, input.projectId);
  const toPath = pathFor(data, input.toProjectId);
  const matchesSource = (item: TodoItem) =>
    item.index === input.index && (input.text === undefined || item.text === input.text);
  if (!fromPath || !toPath) return data;
  if (fromPath === toPath) {
    return updateFile(data, input.projectId, (items) => {
      const item = items.find(matchesSource);
      if (!item) return items;
      const to = Math.min(input.toIndex, items.length);
      const at = to > input.index ? to - 1 : to;
      if (at === input.index) return items;
      const rest = items.filter((entry) => entry.index !== input.index);
      rest.splice(Math.max(at, 0), 0, item);
      return rest;
    });
  }
  const source = [data.inbox, ...data.projects].find((file) => file.canonicalPath === fromPath);
  const moved = source?.items.find(matchesSource);
  if (!moved) return data;
  return mapFiles(data, (file) => {
    if (file.canonicalPath === fromPath) {
      return {
        ...file,
        items: file.items
          .filter((item) => item.index !== input.index)
          .map((item, index) => ({ ...item, index })),
      };
    }
    if (file.canonicalPath === toPath) {
      const items = [...file.items];
      items.splice(Math.min(Math.max(input.toIndex, 0), items.length), 0, moved);
      return { ...file, items: items.map((item, index) => ({ ...item, index })) };
    }
    return file;
  });
}

/**
 * A due reminder is a `!YYYY-MM-DD[ HH:mm]` token inside the task text.
 * Everything in the task line after the token is part of it only when it is
 * whitespace, so `!2026-12-05 09:00` parses but `write !2026-12-05!` does not
 * swallow the trailing exclamation mark, and `!2026-12-05 9:x` is rejected
 * rather than silently falling back to 09:00. Date-only reminders fire at 09:00.
 * All times are local wall time of whoever parses (daemon for notifications,
 * client for display).
 */
const REMINDER_TOKEN =
  /(^|\s)!(\d{4})-(\d{2})-(\d{2})(?:(\s|T)(\d{1,2}):(\d{2})|(?!\s+\d+:))(?=\s|$)/g;

/** The hour a date-only reminder fires at. */
export const REMINDER_DATE_ONLY_HOUR = 9;

export type TaskReminder = {
  /** Epoch milliseconds of the due moment in local time. */
  dueAt: number;
  /** The matched token as written, e.g. `!2026-12-05 09:00`. */
  token: string;
};

function validReminderMatch(match: RegExpExecArray): TaskReminder | null {
  const [, , year, month, day, , hour, minute] = match;
  const y = Number(year);
  const mo = Number(month);
  const d = Number(day);
  const h = hour === undefined ? REMINDER_DATE_ONLY_HOUR : Number(hour);
  const mi = minute === undefined ? 0 : Number(minute);
  if (h > 23 || mi > 59) return null;
  const due = new Date(y, mo - 1, d, h, mi, 0, 0);
  // Reject impossible dates (Feb 30) that Date would silently roll over.
  if (
    due.getFullYear() !== y ||
    due.getMonth() !== mo - 1 ||
    due.getDate() !== d ||
    due.getHours() !== h ||
    due.getMinutes() !== mi
  ) {
    return null;
  }
  return { dueAt: due.getTime(), token: match[0].trim() };
}

/** Parse the first valid reminder token in a task text, or `null`. Strictly validates the calendar date. */
export function parseReminder(text: string): TaskReminder | null {
  for (const match of text.matchAll(REMINDER_TOKEN)) {
    const reminder = validReminderMatch(match);
    if (reminder) return reminder;
  }
  return null;
}

/**
 * The task text with every valid reminder token removed. Only whitespace
 * adjacent to removed tokens is collapsed; unrelated spacing and malformed
 * token-shaped text stay untouched.
 */
export function stripReminder(text: string): string {
  const kept: string[] = [];
  let cursor = 0;
  for (const match of text.matchAll(REMINDER_TOKEN)) {
    if (!validReminderMatch(match)) continue;
    kept.push(text.slice(cursor, match.index));
    cursor = match.index + match[0].length;
  }
  if (cursor === 0) return text;
  kept.push(text.slice(cursor));
  // Trim only the edges that touched a removed token, then rejoin what is left.
  return kept
    .map((piece, i) => {
      const head = i > 0 ? piece.trimStart() : piece;
      return i < kept.length - 1 ? head.trimEnd() : head;
    })
    .filter(Boolean)
    .join(" ");
}

/** The task text as shown to people: without reminder tokens, unless the task is nothing but a token. */
export function taskDisplayTitle(text: string): string {
  return stripReminder(text) || text;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** The canonical `!YYYY-MM-DD HH:mm` token for a due moment. */
export function formatReminderToken(dueAt: number): string {
  const due = new Date(dueAt);
  return `!${due.getFullYear()}-${pad2(due.getMonth() + 1)}-${pad2(due.getDate())} ${formatTimeHHMM(due.getHours(), due.getMinutes())}`;
}

/** Reminder tokens are minute-granular; round up so they never fire before the requested moment. */
export function normalizeReminderDueAt(dueAt: number): number {
  return Math.ceil(dueAt / 60_000) * 60_000;
}

/**
 * Replace the task's reminder token with one for `dueAt`, or remove it when
 * `dueAt` is `null`. Tasks without a token get the new one appended.
 */
export function setTaskReminder(text: string, dueAt: number | null): string {
  const bare = stripReminder(text);
  if (dueAt === null) return bare;
  const token = formatReminderToken(normalizeReminderDueAt(dueAt));
  return bare ? `${bare} ${token}` : token;
}

/**
 * Update a task's visible title while preserving its existing reminder token
 * unless `nextTitle` itself introduces a new valid token. Returns `prev`
 * unchanged on empty input or when the bare title did not change (so date-only
 * or leading tokens are never rewritten or re-armed on a no-op edit).
 */
export function replaceTaskTitle(prev: string, nextTitle: string): string {
  const raw = normalizeTaskText(nextTitle);
  if (!raw) return prev;
  const existing = parseReminder(prev);
  if (!existing) return raw;
  const bare = stripReminder(prev);
  if (!bare) return raw;
  if (raw === bare) return prev;
  return parseReminder(raw) === null ? `${raw} ${existing.token}` : raw;
}

/** A moment on the local calendar. `hour`/`minute` default to the date-only reminder time. */
export function localDueAt(
  year: number,
  month: number,
  day: number,
  hour = REMINDER_DATE_ONLY_HOUR,
  minute = 0,
): number {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
}

const WEEKDAYS_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/** Whole local-calendar day difference (`a - b`), immune to DST transitions. */
export function calendarDayDiff(aMs: number, bMs: number): number {
  const a = new Date(aMs);
  const b = new Date(bMs);
  const aUtc = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
  const bUtc = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((aUtc - bUtc) / 86_400_000);
}

/** Format an hour/minute pair as `HH:mm`. */
export function formatTimeHHMM(hour: number, minute: number): string {
  return `${pad2(hour)}:${pad2(minute)}`;
}

/**
 * Parse flexible time input (`14:30`, `9:05`, `1430`, `930`, `9`).
 * Returns `{ hour, minute }` or `null` for invalid values.
 */
export function parseTimeInput(input: string): { hour: number; minute: number } | null {
  const match = /^(?:(\d{1,2}):(\d{2})|(\d{1,2})|(\d{1,2})(\d{2}))$/.exec(input.trim());
  if (!match) return null;
  const hour = Number(match[1] ?? match[3] ?? match[4]);
  const minute = Number(match[2] ?? match[5] ?? 0);
  return hour <= 23 && minute <= 59 ? { hour, minute } : null;
}

/**
 * Step a reminder time forward or backward onto a clean `stepMinutes` grid
 * (default 15 min), wrapping cleanly within 00:00–23:59.
 */
export function stepReminderTime(
  hour: number,
  minute: number,
  direction: -1 | 1,
  stepMinutes = 15,
): { hour: number; minute: number } {
  const total = hour * 60 + minute;
  const day = 24 * 60;
  const next =
    direction > 0
      ? (Math.floor(total / stepMinutes) + 1) * stepMinutes
      : (Math.ceil(total / stepMinutes) - 1) * stepMinutes;
  const wrapped = ((next % day) + day) % day;
  return { hour: Math.floor(wrapped / 60), minute: wrapped % 60 };
}

/**
 * Smart default time for an uncustomized date pick: `09:00` for other days (or
 * today before 09:00), else the next whole hour (or +15m capped at 23:59 near
 * midnight) so picking today is never already due.
 */
export function defaultReminderTimeForDate(
  year: number,
  month: number,
  day: number,
  now: number,
): { hour: number; minute: number } {
  const candidate = localDueAt(year, month, day, REMINDER_DATE_ONLY_HOUR, 0);
  if (calendarDayDiff(candidate, now) === 0 && candidate <= now) {
    const nowDate = new Date(now);
    const nextHour = nowDate.getHours() + 1;
    if (nextHour <= 23) return { hour: nextHour, minute: 0 };
    return { hour: 23, minute: Math.min(59, nowDate.getMinutes() + 15) };
  }
  return { hour: REMINDER_DATE_ONLY_HOUR, minute: 0 };
}

export type CalendarCell = {
  year: number;
  month: number;
  day: number;
  inMonth: boolean;
};

/** Shift a 1-based `{ year, month }` by `delta` months. */
export function shiftCalendarMonth(
  year: number,
  month: number,
  delta: number,
): { year: number; month: number } {
  const date = new Date(year, month - 1 + delta, 1);
  return { year: date.getFullYear(), month: date.getMonth() + 1 };
}

/** e.g. `December 2026`. */
export function formatCalendarMonthTitle(year: number, month: number): string {
  return `${MONTHS[month - 1]} ${year}`;
}

/**
 * Build a Monday-first calendar grid (4 to 6 full 7-day rows) for a 1-based month.
 * Leading and trailing days from adjacent months are marked `inMonth: false`.
 */
export function buildCalendarMonth(year: number, month: number): CalendarCell[] {
  // Convert JS Sunday=0..Saturday=6 into Monday=0..Sunday=6.
  const leading = (new Date(year, month - 1, 1).getDay() + 6) % 7;
  const totalDays = new Date(year, month, 0).getDate();
  const totalCells = Math.ceil((leading + totalDays) / 7) * 7;

  const cells: CalendarCell[] = [];
  for (let i = 0; i < totalCells; i++) {
    const date = new Date(year, month - 1, 1 - leading + i);
    cells.push({
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      inMonth: i >= leading && i < leading + totalDays,
    });
  }
  return cells;
}

function shortMonthDay(date: Date): string {
  return `${MONTHS[date.getMonth()].slice(0, 3)} ${date.getDate()}`;
}

export type ReminderQuickPreset = {
  id: "in-1h" | "tonight" | "tomorrow" | "next-week";
  label: string;
  hint: string;
  icon: "Clock" | "Moon" | "Sun" | "CalendarDays";
  tone: "accent" | "warning" | "muted";
  dueAt: number;
};

/**
 * Things 3 + Todoist inspired 1-tap scheduling shortcuts, using local calendar
 * arithmetic (DST-safe) and minute-rounded timestamps.
 */
export function reminderQuickPresets(now: number): ReminderQuickPreset[] {
  const base = new Date(now);
  const calendarDayAt = (daysAhead: number, hour: number) =>
    localDueAt(base.getFullYear(), base.getMonth() + 1, base.getDate() + daysAhead, hour, 0);

  const inOneHour = normalizeReminderDueAt(now + 60 * 60 * 1000);
  const inOneHourDate = new Date(inOneHour);
  const presets: ReminderQuickPreset[] = [
    {
      id: "in-1h",
      label: "In 1 hour",
      hint: formatTimeHHMM(inOneHourDate.getHours(), inOneHourDate.getMinutes()),
      icon: "Clock",
      tone: "accent",
      dueAt: inOneHour,
    },
  ];

  const evening = calendarDayAt(0, 18);
  if (evening - inOneHour >= 30 * 60 * 1000) {
    presets.push({
      id: "tonight",
      label: "This evening",
      hint: "18:00",
      icon: "Moon",
      tone: "warning",
      dueAt: evening,
    });
  }

  const tomorrow = calendarDayAt(1, REMINDER_DATE_ONLY_HOUR);
  const tomorrowDate = new Date(tomorrow);
  presets.push({
    id: "tomorrow",
    label: "Tomorrow",
    hint: `${WEEKDAYS_SHORT[tomorrowDate.getDay()]} ${formatTimeHHMM(REMINDER_DATE_ONLY_HOUR, 0)}`,
    icon: "Sun",
    tone: "warning",
    dueAt: tomorrow,
  });

  // Next Monday — on Sunday (0), +8 skips Monday because it is already "Tomorrow".
  const nextWeek = calendarDayAt(8 - base.getDay(), REMINDER_DATE_ONLY_HOUR);
  const nextWeekDate = new Date(nextWeek);
  presets.push({
    id: "next-week",
    label: "Next week",
    hint: `${WEEKDAYS_SHORT[nextWeekDate.getDay()]} ${shortMonthDay(nextWeekDate)}`,
    icon: "CalendarDays",
    tone: "muted",
    dueAt: nextWeek,
  });

  return presets;
}

/**
 * Human-readable reminder label inspired by Things & Todoist:
 * `Today 14:30`, `Tomorrow 09:00`, `Yesterday 18:00`, `Fri 15:00`,
 * `Dec 15 09:00`, or `Jan 5, 2027 09:00`.
 */
export function formatReminderLabel(dueAt: number, now: number): string {
  const due = new Date(dueAt);
  const today = new Date(now);
  const diff = calendarDayDiff(dueAt, now);
  const time = formatTimeHHMM(due.getHours(), due.getMinutes());
  if (diff === 0) return `Today ${time}`;
  if (diff === 1) return `Tomorrow ${time}`;
  if (diff === -1) return `Yesterday ${time}`;
  if (diff >= 2 && diff <= 6) return `${WEEKDAYS_SHORT[due.getDay()]} ${time}`;
  const monthDay = shortMonthDay(due);
  if (due.getFullYear() === today.getFullYear()) return `${monthDay} ${time}`;
  return `${monthDay}, ${due.getFullYear()} ${time}`;
}

export type ReminderUrgency = "overdue" | "soon" | "future";

/** Chip urgency: already due, due within `soonMs` (default 24h), or later. Done tasks never use this. */
export function reminderUrgency(dueAt: number, now: number, soonMs = 24 * 60 * 60 * 1000): ReminderUrgency {
  if (dueAt <= now) return "overdue";
  return dueAt - now <= soonMs ? "soon" : "future";
}

export type ScheduledTodoEntry = {
  file: TodoFile;
  item: TodoItem;
  dueAt: number;
};

export type ScheduledTodoGroups = {
  overdue: ScheduledTodoEntry[];
  today: ScheduledTodoEntry[];
  upcoming: ScheduledTodoEntry[];
};

/**
 * Collect all open tasks with valid reminders across `files`, deduplicated by
 * file path and sorted chronologically. Pure and `now`-free, so callers can
 * memoize it on `files` alone and re-bucket cheaply as the clock ticks.
 */
export function collectScheduledTodos(files: readonly TodoFile[]): ScheduledTodoEntry[] {
  const seenPaths = new Set<string>();
  const entries: ScheduledTodoEntry[] = [];
  for (const file of files) {
    if (seenPaths.has(file.canonicalPath)) continue;
    seenPaths.add(file.canonicalPath);
    for (const item of file.items) {
      if (item.done) continue;
      const reminder = parseReminder(item.text);
      if (!reminder) continue;
      entries.push({ file, item, dueAt: reminder.dueAt });
    }
  }
  entries.sort(
    (a, b) =>
      a.dueAt - b.dueAt || a.file.label.localeCompare(b.file.label) || a.item.index - b.item.index,
  );
  return entries;
}

/** Split chronologically sorted entries into Overdue / Today / Upcoming for `now`. */
export function bucketScheduledTodos(
  entries: readonly ScheduledTodoEntry[],
  now: number,
): ScheduledTodoGroups {
  const overdue: ScheduledTodoEntry[] = [];
  const today: ScheduledTodoEntry[] = [];
  const upcoming: ScheduledTodoEntry[] = [];
  for (const entry of entries) {
    if (entry.dueAt <= now) overdue.push(entry);
    else if (calendarDayDiff(entry.dueAt, now) === 0) today.push(entry);
    else upcoming.push(entry);
  }
  return { overdue, today, upcoming };
}

/**
 * Minimal vertical scroll offset that makes a target visible inside a
 * container. Window coordinates are only compared within one measurement, so
 * the current offset converts their delta into content coordinates. Tall
 * targets align to the top; smaller targets scroll only the amount needed to
 * reveal the clipped edge.
 */
export function scrollOffsetToReveal({
  currentOffset,
  containerTop,
  containerHeight,
  targetTop,
  targetHeight,
  topMargin = 8,
  bottomMargin = 8,
}: {
  currentOffset: number;
  containerTop: number;
  containerHeight: number;
  targetTop: number;
  targetHeight: number;
  topMargin?: number;
  bottomMargin?: number;
}): number {
  if (containerHeight <= 0 || targetHeight < 0) return Math.max(0, currentOffset);
  const visibleTop = containerTop + topMargin;
  const visibleBottom = containerTop + containerHeight - bottomMargin;
  const targetBottom = targetTop + targetHeight;
  let adjustment = 0;
  if (targetHeight + topMargin + bottomMargin >= containerHeight) {
    adjustment = targetTop - visibleTop;
  } else if (targetBottom > visibleBottom) {
    adjustment = targetBottom - visibleBottom;
  } else if (targetTop < visibleTop) {
    adjustment = targetTop - visibleTop;
  }
  return Math.max(0, currentOffset + adjustment);
}

export const DRAG_HOLD_MS = 250;
export const DRAG_SLOP_PX = 10;
export const DRAG_SUPPRESS_PRESS_MS = 50;

/** The shared shape of touch, mouse, and pointer events: page coordinates only. */
export type DragPointEvent = {
  nativeEvent: {
    pageX?: number;
    pageY?: number;
    touches?: ArrayLike<{ pageX: number; pageY: number }>;
    changedTouches?: ArrayLike<{ pageX: number; pageY: number }>;
  };
};

export function eventPoint(event: DragPointEvent): { x: number; y: number } | null {
  const { nativeEvent } = event;
  const source =
    typeof nativeEvent.pageX === "number" && typeof nativeEvent.pageY === "number"
      ? nativeEvent
      : (nativeEvent.touches?.[0] ?? nativeEvent.changedTouches?.[0]);
  return source && typeof source.pageX === "number" && typeof source.pageY === "number"
    ? { x: source.pageX, y: source.pageY }
    : null;
}

export type DragZoneRect = {
  kind: "row" | "end";
  file: TodoFile;
  item: TodoItem | null;
  x: number;
  y: number;
  w: number;
  h: number;
};

/** `x`/`y`/`w` locate the indicator line in window coordinates. */
export type ActiveDrop = { file: TodoFile; toIndex: number; x: number; y: number; w: number };

export function computeDropTarget(
  rects: readonly DragZoneRect[],
  pageY: number,
): ActiveDrop | null {
  for (const rect of rects) {
    if (rect.kind !== "row" || !rect.item) continue;
    if (pageY >= rect.y && pageY <= rect.y + rect.h) {
      const after = pageY > rect.y + rect.h / 2;
      return {
        file: rect.file,
        toIndex: after ? rect.item.index + 1 : rect.item.index,
        x: rect.x,
        y: after ? rect.y + rect.h : rect.y,
        w: rect.w,
      };
    }
  }
  for (const rect of rects) {
    if (rect.kind !== "end") continue;
    if (pageY >= rect.y && pageY <= rect.y + rect.h) {
      return {
        file: rect.file,
        toIndex: rect.file.items.length,
        x: rect.x,
        y: rect.y + rect.h,
        w: rect.w,
      };
    }
  }
  return null;
}

/**
 * Long-press drag state machine for a surface. Holding a row for `DRAG_HOLD_MS`
 * without moving past `DRAG_SLOP_PX` starts the drag; moving past the slop
 * before the hold elapses disarms it so scrolling is unaffected. Once armed,
 * `shouldIgnorePress()` stays true across the release (`DRAG_SUPPRESS_PRESS_MS`)
 * so a trailing click/onPress on the row's controls is suppressed.
 */
export function createLongPressDrag(callbacks: {
  onBegin(key: string, pageX: number, pageY: number): boolean;
  onMove(pageX: number, pageY: number): void;
  onEnd(commit: boolean): void;
}) {
  let activeKey: string | null = null;
  let armTimer: ReturnType<typeof setTimeout> | null = null;
  let armState: { key: string; startX: number; startY: number; x: number; y: number } | null = null;
  let suppressPress = false;
  let suppressTimer: ReturnType<typeof setTimeout> | null = null;

  const cancelArm = () => {
    if (armTimer) {
      clearTimeout(armTimer);
      armTimer = null;
    }
    armState = null;
  };

  return {
    get isDragging() {
      return activeKey !== null;
    },
    arm(key: string, pageX: number, pageY: number) {
      if (activeKey !== null || armTimer !== null) return;
      if (suppressTimer) {
        clearTimeout(suppressTimer);
        suppressTimer = null;
      }
      suppressPress = false;
      armState = { key, startX: pageX, startY: pageY, x: pageX, y: pageY };
      armTimer = setTimeout(() => {
        const pending = armState;
        armTimer = null;
        armState = null;
        if (!pending) return;
        suppressPress = true;
        if (callbacks.onBegin(pending.key, pending.x, pending.y)) {
          activeKey = pending.key;
        }
      }, DRAG_HOLD_MS);
    },
    move(event: DragPointEvent) {
      const point = eventPoint(event);
      if (!point) return;
      if (armState) {
        armState.x = point.x;
        armState.y = point.y;
        if (
          Math.abs(point.x - armState.startX) > DRAG_SLOP_PX ||
          Math.abs(point.y - armState.startY) > DRAG_SLOP_PX
        ) {
          cancelArm();
        }
        return;
      }
      if (activeKey === null) return;
      callbacks.onMove(point.x, point.y);
    },
    end(commit: boolean) {
      cancelArm();
      if (suppressPress) {
        if (suppressTimer) clearTimeout(suppressTimer);
        suppressTimer = setTimeout(() => {
          suppressTimer = null;
          suppressPress = false;
        }, DRAG_SUPPRESS_PRESS_MS);
      }
      if (activeKey === null) return;
      activeKey = null;
      callbacks.onEnd(commit);
    },
    shouldIgnorePress() {
      cancelArm();
      return suppressPress || activeKey !== null;
    },
    disarmZone(key: string) {
      if (armState?.key === key) cancelArm();
    },
    dispose() {
      cancelArm();
      if (suppressTimer) {
        clearTimeout(suppressTimer);
        suppressTimer = null;
      }
    },
  };
}

export const DOUBLE_TAP_WINDOW_MS = 350;
export const DOUBLE_TAP_SLOP_PX = 24;
// Pointer and touch event streams can both fire for one physical tap; events
// arriving this close together at the same spot are the same tap, not two.
export const TAP_DEDUPE_MS = 60;

export type PaperRowEditingMode = "inline" | "external";
export type PaperRowTapAction = "open-card" | "open-external-editor" | "none";

/** Row activation differs by surface: inline surfaces open the paper card,
 * while external-editing surfaces reserve the double tap for opening the full editor. */
export function paperRowTapAction(
  mode: PaperRowEditingMode,
  doubleTap: boolean,
): PaperRowTapAction {
  if (mode === "external") return doubleTap ? "open-external-editor" : "none";
  return "open-card";
}

export type TapStamp = { x: number; y: number; time: number };
export type TapTracker = {
  /** First tap awaiting a possible second tap. */
  last: TapStamp | null;
  /** Second tap that already fired the double-tap action. */
  completed: TapStamp | null;
};

function sameTapEvent(a: TapStamp, b: TapStamp): boolean {
  const dt = b.time - a.time;
  return (
    dt >= 0 &&
    dt <= TAP_DEDUPE_MS &&
    Math.abs(b.x - a.x) <= DOUBLE_TAP_SLOP_PX &&
    Math.abs(b.y - a.y) <= DOUBLE_TAP_SLOP_PX
  );
}

/**
 * Double-tap detector state machine fed with every tap-ending event.
 * Duplicate stream events within TAP_DEDUPE_MS fold into either the pending
 * first tap or the completed second tap; without the latter check the
 * duplicate copy of the second tap would start another double-tap sequence.
 * A real second tap inside the window resets the pending tap so a triple tap
 * cannot retrigger it.
 */
export function trackTap(
  state: TapTracker | null,
  next: TapStamp,
): TapTracker & { double: boolean } {
  const last = state?.last ?? null;
  const completed = state?.completed ?? null;
  if ((completed && sameTapEvent(completed, next)) || (last && sameTapEvent(last, next))) {
    return { last, completed, double: false };
  }
  if (last) {
    const dt = next.time - last.time;
    const near =
      Math.abs(next.x - last.x) <= DOUBLE_TAP_SLOP_PX &&
      Math.abs(next.y - last.y) <= DOUBLE_TAP_SLOP_PX;
    if (near && dt >= 0 && dt <= DOUBLE_TAP_WINDOW_MS) return { last: null, completed: next, double: true };
  }
  return { last: next, completed: null, double: false };
}

/** Clear an owned popover only when the requester still owns it. */
export function clearOwnedPopover<T extends { owner: string }>(current: T | null, owner: string): T | null {
  return current && current.owner !== owner ? current : null;
}

/**
 * Dropdown-style floating popover placement in host-local coordinates. The
 * popover opens just below the anchor (the press point) and flips above it
 * when there is not enough room; both axes are then clamped so the popover
 * stays inside the host with `pad` of clearance.
 */
export function floatingPopoverPosition({
  anchor,
  host,
  size,
  pad = 6,
  gap = 4,
}: {
  anchor: { x: number; y: number };
  host: { w: number; h: number };
  size: { w: number; h: number };
  pad?: number;
  gap?: number;
}): { x: number; y: number } {
  const maxX = Math.max(host.w - size.w - pad, pad);
  const maxY = Math.max(host.h - size.h - pad, pad);
  const x = Math.min(Math.max(anchor.x - gap, pad), maxX);
  let y = anchor.y + gap;
  if (y + size.h > host.h - pad) y = anchor.y - size.h - gap;
  y = Math.min(Math.max(y, pad), maxY);
  return { x, y };
}

/**
 * Where a composer-pill popover copy sits once the host has placed it.
 *
 * Paseo shares one pill's open state across every mounted copy of the same
 * composer's pill track (getpaseo/paseo#11746): a hidden copy (a retained tab
 * parked with `display:none`) opens its own popover too, and because its
 * anchor measures 0×0 at the window origin, the host flips `side="top"` to
 * `"bottom"` with the composer's 12px offset and clamps x to its 8px edge
 * padding. Measuring the plugin's inner content view adds the host's 1px
 * border and (on Paseo <= 0.19.2) MenuPage + PluginPopoverContent padding
 * (4px vertical + 12px all sides), landing around (21, 29) on 0.18.2–0.19.2
 * and (9, 13) on newer raw-canvas builds.
 *
 * Before placement the host parks every copy far off-screen (-9999), and an
 * unlaid-out first frame can report a 0×0 rect at the origin — both stay
 * `"offscreen"` so the guard keeps polling instead of collapsing a real copy.
 */
export function pillPopoverPlacement(
  rect: { x: number; y: number; w: number; h: number },
  { corner = 40, offscreen = -1000 }: { corner?: number; offscreen?: number } = {},
): "offscreen" | "corner" | "anchored" {
  if (
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.w) ||
    !Number.isFinite(rect.h) ||
    rect.w <= 0 ||
    rect.h <= 0
  ) {
    return "offscreen";
  }
  if (rect.x <= offscreen || rect.y <= offscreen) return "offscreen";
  if (rect.x <= corner && rect.y <= corner) return "corner";
  return "anchored";
}

export interface PopoverDomNode {
  tagName?: string;
  parentElement?: PopoverDomNode | null;
  children?: ArrayLike<PopoverDomNode>;
  getAttribute?: (name: string) => string | null;
}

/**
 * Given a DOM node inside a Paseo `AnchoredSurface` popover on web, returns
 * the enclosing `MenuOverlay` container (which owns both the `FloatingSurface`
 * chrome and its full-screen dismiss backdrop) when it matches Paseo's
 * `[backdrop(role=button), holder > surface(data-menu-surface=true)]` shape,
 * or falls back to the `FloatingSurface` node itself. Returns `null` outside a
 * Paseo menu surface.
 */
export function findPopoverOverlayTarget(node: PopoverDomNode | null): PopoverDomNode | null {
  let current: PopoverDomNode | null | undefined = node;
  let surface: PopoverDomNode | null = null;
  while (current) {
    if (current.getAttribute?.("data-menu-surface") === "true") {
      surface = current;
      break;
    }
    current = current.parentElement;
  }
  if (!surface) return null;

  const holder = surface.parentElement ?? null;
  const overlay = holder?.parentElement ?? null;
  const tag = overlay?.tagName?.toUpperCase();
  if (
    overlay &&
    overlay.parentElement &&
    tag !== "BODY" &&
    tag !== "HTML" &&
    overlay.children &&
    overlay.children.length === 2
  ) {
    const first = overlay.children[0];
    const second = overlay.children[1];
    const sibling = first === holder ? second : second === holder ? first : null;
    if (sibling && sibling.getAttribute?.("role") === "button") {
      return overlay;
    }
  }
  return surface;
}

/** Window-coordinate hit test against a measured rect, with `pad` slack on every edge. */
export function pointInsideRect(
  point: { x: number; y: number },
  rect: { x: number; y: number; w: number; h: number },
  pad = 0,
): boolean {
  return (
    point.x >= rect.x - pad &&
    point.x <= rect.x + rect.w + pad &&
    point.y >= rect.y - pad &&
    point.y <= rect.y + rect.h + pad
  );
}

export const HORIZONTAL_DRAG_SLOP_PX = 6;
const WHEEL_LINE_HEIGHT_PX = 16;

/**
 * Convert a vertical-dominant mouse wheel event into a horizontal scroll delta
 * in pixels. Returns `null` when horizontal scrolling is already dominant
 * (trackpad swipes, shift+wheel), `ctrlKey` is held (pinch-to-zoom), or
 * `deltaY` is 0 so native scrolling and zoom run untouched.
 */
export function wheelDeltaToHorizontalPx(
  event: { deltaX: number; deltaY: number; deltaMode: number; ctrlKey?: boolean },
  viewportWidth: number,
): number | null {
  if (event.ctrlKey || event.deltaY === 0 || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) {
    return null;
  }
  const scale =
    event.deltaMode === 1
      ? WHEEL_LINE_HEIGHT_PX
      : event.deltaMode === 2
        ? Math.max(viewportWidth, 1)
        : 1;
  return event.deltaY * scale;
}

/**
 * Whether a horizontal scroller can still consume a wheel delta in its
 * direction. Translating a vertical wheel into horizontal scrolling must not
 * swallow the event once the scroller is pinned at the edge the delta pushes
 * toward — the gesture should fall through to vertical page scrolling there.
 */
export function canConsumeHorizontalWheelDelta(
  position: { scrollLeft: number; scrollWidth: number; clientWidth: number },
  deltaX: number,
): boolean {
  if (deltaX === 0) return false;
  const maxScroll = Math.max(position.scrollWidth - position.clientWidth, 0);
  if (maxScroll <= 1) return false;
  return deltaX > 0 ? position.scrollLeft < maxScroll - 1 : position.scrollLeft > 1;
}

/**
 * Desktop-web mouse drag-to-scroll state machine for a horizontal scroller.
 * Ignores presses when the scroller does not overflow, latches into drag mode
 * once pointer movement crosses `slopPx` (preventing reversal dead zones),
 * auto-ends if the primary button is released off-window, and suppresses only
 * the single trailing click after an actual drag.
 */
export function createHorizontalDragScroll(
  callbacks: {
    canScroll(): boolean;
    scrollBy(deltaX: number): void;
  },
  slopPx = HORIZONTAL_DRAG_SLOP_PX,
) {
  let active = false;
  let hasDragged = false;
  let lastX = 0;
  let accumulated = 0;
  let suppressClick = false;
  let suppressTimer: ReturnType<typeof setTimeout> | null = null;

  const clearSuppressTimer = () => {
    if (suppressTimer !== null) {
      clearTimeout(suppressTimer);
      suppressTimer = null;
    }
  };

  const endDrag = () => {
    if (!active) return;
    active = false;
    hasDragged = false;
    if (suppressClick) {
      clearSuppressTimer();
      suppressTimer = setTimeout(() => {
        suppressTimer = null;
        suppressClick = false;
      }, 0);
    }
  };

  return {
    down(event: { button: number; clientX: number }): boolean {
      if (event.button !== 0 || !callbacks.canScroll()) return false;
      clearSuppressTimer();
      suppressClick = false;
      active = true;
      hasDragged = false;
      lastX = event.clientX;
      accumulated = 0;
      return true;
    },
    move(event: { clientX: number; buttons?: number }): boolean {
      if (!active) return false;
      if (typeof event.buttons === "number" && (event.buttons & 1) === 0) {
        endDrag();
        return false;
      }
      const delta = event.clientX - lastX;
      lastX = event.clientX;
      if (hasDragged) {
        if (delta !== 0) callbacks.scrollBy(-delta);
        return true;
      }
      accumulated += delta;
      if (Math.abs(accumulated) < slopPx) return false;
      hasDragged = true;
      suppressClick = true;
      callbacks.scrollBy(-accumulated);
      return true;
    },
    up() {
      endDrag();
    },
    shouldSuppressClick(): boolean {
      if (!suppressClick) return false;
      suppressClick = false;
      clearSuppressTimer();
      return true;
    },
    dispose() {
      active = false;
      hasDragged = false;
      suppressClick = false;
      clearSuppressTimer();
    },
  };
}

export const listTodos = defineRpc({
  name: "todo.list",
  input: z.object({}),
  output: z.object({
    inbox: todoFileSchema,
    projects: z.array(todoFileSchema),
    /** Ids of projects whose root resolves to `~`; their tasks live in `inbox`. */
    homeProjectIds: z.array(z.string()),
  }),
});

export const addTodo = defineRpc({
  name: "todo.add",
  input: z.object({
    projectId: z.string().nullable(),
    text: z.string().trim().min(1),
  }),
  output: z.object({ ok: z.boolean() }),
});

/**
 * `text` is the item content the client last saw. The server compares it before
 * mutating so a stale `index` (the file changed since the last poll) can never
 * toggle or delete the wrong task.
 */
export const toggleTodo = defineRpc({
  name: "todo.toggle",
  input: z.object({
    projectId: z.string().nullable(),
    index: z.number().int().nonnegative(),
    text: z.string(),
  }),
  output: z.object({ ok: z.boolean() }),
});

export const editTodo = defineRpc({
  name: "todo.edit",
  input: z.object({
    projectId: z.string().nullable(),
    index: z.number().int().nonnegative(),
    /** The item text the client last saw; mismatches are refused like toggle/remove. */
    text: z.string(),
    newText: z.string().trim().min(1),
  }),
  output: z.object({ ok: z.boolean() }),
});

/**
 * Replaces the task's note (an empty `note` clears it). `text` is the same
 * stale-index guard used by toggle/edit/remove.
 */
export const noteTodo = defineRpc({
  name: "todo.note",
  input: z.object({
    projectId: z.string().nullable(),
    index: z.number().int().nonnegative(),
    text: z.string(),
    note: z.string(),
  }),
  output: z.object({ ok: z.boolean() }),
});

/**
 * Binds or unbinds (`workspaceId: null`) a workspace on the task at `index`.
 * Stored as `[label](paseo:workspace:<id>)` at the top of the task's note
 * block. `text` is the same stale-index guard used by toggle/edit/note/remove.
 */
export const linkTodo = defineRpc({
  name: "todo.link",
  input: z.object({
    projectId: z.string().nullable(),
    index: z.number().int().nonnegative(),
    text: z.string(),
    workspaceId: z.string().trim().min(1).nullable(),
    workspaceLabel: z.string().nullable().optional(),
  }),
  output: z.object({ ok: z.boolean() }),
});

export const removeTodo = defineRpc({
  name: "todo.remove",
  input: z.object({
    projectId: z.string().nullable(),
    index: z.number().int().nonnegative(),
    /** The item text the client last saw; mismatches are refused like toggle/edit. */
    text: z.string(),
  }),
  output: z.object({ ok: z.boolean() }),
});

/**
 * Moves the item at `index` so it lands before the item at `toIndex` in the
 * destination list (pre-move numbering; `toIndex === items.length` appends).
 * Works within one file and across files; the task keeps its done state and
 * its indented note block. `text` is the same stale-index guard used by the
 * other mutations, checked against the item being moved.
 */
export const moveTodo = defineRpc({
  name: "todo.move",
  input: z.object({
    projectId: z.string().nullable(),
    index: z.number().int().nonnegative(),
    text: z.string(),
    toProjectId: z.string().nullable(),
    toIndex: z.number().int().nonnegative(),
  }),
  output: z.object({ ok: z.boolean() }),
});
