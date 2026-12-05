import { randomUUID } from "node:crypto";
import { chmod, lstat, readFile, readlink, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { RpcInput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  addTodo,
  editTodo,
  linkTodo,
  listTodos,
  messageOf,
  moveTodo,
  normalizeNoteText,
  normalizeTaskText,
  noteTodo,
  removeTodo,
  toggleTodo,
  type TodoItem,
} from "../shared/todo";

export type PaseoApi = PluginHandlerContext["paseo"];
type Project = Awaited<ReturnType<PaseoApi["projects"]["list"]>>["projects"][number];

const HOME_DIR = resolve(homedir());
export const INBOX_FILE = join(HOME_DIR, "TODO.md");
export const PASEO_HOME = join(HOME_DIR, ".paseo");
const CHECKBOX = /^(\s*[-*+]\s+\[)([ xX])(\]\s+)(.*?)$/;
const WORKSPACE_LINK = /^\[([^\]]*)\]\(paseo:workspace:([^\s)]+)\)$/;
const STALE_TASK = "This task changed on disk. Refresh and try again.";
const PROJECTS_TIMEOUT_MS = 10_000;

/** One physical line plus the exact line ending that followed it. */
type Line = { text: string; eol: string };

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Canonicalize a path for comparison (symlinks resolved). Missing paths fall
 * back to plain normalization so they can still be classified.
 */
function canonicalDir(path: string): Promise<string> {
  return realpath(path).catch(() => resolve(path));
}

let homeDirs: Promise<{ home: string; paseo: string }> | undefined;

function canonicalHomeDirs() {
  homeDirs ??= Promise.all([canonicalDir(HOME_DIR), canonicalDir(PASEO_HOME)]).then(
    ([home, paseo]) => ({ home, paseo }),
  );
  return homeDirs;
}

export async function readText(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return "";
    throw error;
  }
}

/**
 * Replace `path` through a temp file + `rename`, so a concurrent reader sees the
 * old file or the new one, never a partial one. Symlinks are resolved first so
 * the link's target is rewritten instead of the link. Keeps the permission
 * bits, and falls back to an in-place write when the temp file cannot be
 * created (read-only directory).
 */
export async function writeText(path: string, content: string): Promise<void> {
  // Canonicalizing first also resolves a dangling symlink to its missing
  // target, so even that first write is an atomic temp-file rename instead of
  // a truncating write through the link.
  const target = await canonicalTodoPath(path);
  const mode = await stat(target).then(
    (info) => info.mode & 0o7777,
    () => undefined,
  );
  const temp = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, content, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    const code = errorCode(error);
    if (code === "EACCES" || code === "EPERM") return writeFile(target, content, "utf8");
    // The temp file may exist already (e.g. ENOSPC mid-write).
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
  try {
    // writeFile's `mode` option is filtered by umask, so set it explicitly.
    if (mode !== undefined) await chmod(temp, mode);
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

/** Split on `\r\n`, `\n` or `\r`, keeping each line's own terminator. */
function splitLines(source: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (char !== "\n" && char !== "\r") continue;
    const eol = char === "\r" && source[i + 1] === "\n" ? "\r\n" : char;
    lines.push({ text: source.slice(start, i), eol });
    i += eol.length - 1;
    start = i + 1;
  }
  if (start < source.length) lines.push({ text: source.slice(start), eol: "" });
  return lines;
}

function joinLines(lines: Line[]): string {
  return lines.map((line) => line.text + line.eol).join("");
}

/**
 * Indented lines under a task are its note block. Whitespace-only lines are
 * absorbed (they contribute no text but are rewritten with the block); without
 * that they'd strand the indented lines below them as invisible leftovers.
 * Indented checkboxes stay separate items, as before.
 */
function isNoteLine(text: string): boolean {
  return /^\s/.test(text) && !CHECKBOX.test(text);
}

/** The line after the note block that belongs to the task on line `line`. */
function noteBlockEnd(lines: Line[], line: number): number {
  let end = line + 1;
  while (end < lines.length && isNoteLine(lines[end].text)) end++;
  return end;
}

/**
 * The note text of an indented line. Checkbox-shaped notes are written with a
 * zero-width space after the indent (see noteTodoHandler); it is not
 * whitespace, so trim() keeps it and it is dropped here to round-trip.
 */
function noteText(text: string): string {
  const trimmed = text.trim();
  return trimmed.startsWith("\u200B") ? trimmed.slice(1) : trimmed;
}

/**
 * Parse a `[label](paseo:workspace:<id>)` marker line. User-written note lines
 * that happen to match this shape are prefixed with `\u200B` on write (like
 * checkbox-shaped notes), so `text.trim()` here only matches real bindings.
 */
function parseWorkspaceLink(text: string): { workspaceId: string; workspaceLabel: string } | null {
  const match = WORKSPACE_LINK.exec(text.trim());
  if (!match) return null;
  const workspaceId = match[2];
  const workspaceLabel = match[1].trim() || workspaceId;
  return { workspaceId, workspaceLabel };
}

function formatWorkspaceLink(workspaceId: string, workspaceLabel?: string | null): string {
  const id = workspaceId.trim();
  if (!id || /[\s)]/.test(id)) throw new Error("Workspace id is invalid");
  const label = normalizeTaskText(workspaceLabel ?? "").replace(/[\[\]]/g, "").trim() || id;
  return `[${label}](paseo:workspace:${id})`;
}

export function parseItems(source: string): TodoItem[] {
  const items: TodoItem[] = [];
  const lines = splitLines(source);
  for (let i = 0; i < lines.length; i++) {
    const match = CHECKBOX.exec(lines[i].text);
    if (!match) continue;
    const note: string[] = [];
    let workspaceId: string | null = null;
    let workspaceLabel: string | null = null;
    while (i + 1 < lines.length && isNoteLine(lines[i + 1].text)) {
      const raw = lines[++i].text;
      const link = parseWorkspaceLink(raw);
      if (link) {
        if (workspaceId === null) {
          workspaceId = link.workspaceId;
          workspaceLabel = link.workspaceLabel;
        }
        continue;
      }
      const text = noteText(raw);
      if (text) note.push(text);
    }
    items.push({
      index: items.length,
      text: match[4].trim(),
      done: match[2] !== " ",
      note: note.join("\n"),
      workspaceId,
      workspaceLabel,
    });
  }
  return items;
}

/** The physical line of item `itemIndex`, or `lines.length` when past the end. */
function itemLine(lines: Line[], itemIndex: number): number {
  let seen = 0;
  for (let line = 0; line < lines.length; line++) {
    if (CHECKBOX.test(lines[line].text) && seen++ === itemIndex) return line;
  }
  return lines.length;
}

/**
 * Find the physical line of item `index`, refusing to act when that item no
 * longer has the text the client saw (the file changed since its last poll).
 */
function locateLine(lines: Line[], index: number, text: string) {
  const line = itemLine(lines, index);
  const match = line < lines.length ? CHECKBOX.exec(lines[line].text) : null;
  if (!match || match[4].trim() !== text) throw new Error(STALE_TASK);
  return { line, match };
}

/** The file's most common line ending; `\n` when there are none yet. */
function dominantEol(lines: Line[]): string {
  const counts = new Map<string, number>();
  for (const { eol } of lines) {
    if (eol) counts.set(eol, (counts.get(eol) ?? 0) + 1);
  }
  let best = "\n";
  let bestCount = 0;
  for (const [eol, count] of counts) {
    if (count > bestCount) {
      best = eol;
      bestCount = count;
    }
  }
  return best;
}

function projectLabel(project: Project): string {
  return project.projectCustomName ?? project.projectDisplayName;
}

export type TodoTarget = {
  projectId: string;
  label: string;
  path: string;
  canonicalPath: string;
};

/**
 * Canonicalize a possibly missing path, resolving symlinks even when their
 * final target does not exist yet. `realpath` alone cannot do that dangling
 * case; treating the symlink as the identity would make the link and its
 * target look like two different TODO.md files until the target first exists.
 */
async function canonicalPossiblyMissingPath(path: string, seen = new Set<string>()): Promise<string> {
  const absolute = resolve(path);
  if (seen.has(absolute)) {
    const error = new Error(`Symlink cycle while resolving ${absolute}`) as Error & { code?: string };
    error.code = "ELOOP";
    throw error;
  }
  seen.add(absolute);
  try {
    return await realpath(absolute);
  } catch {
    const link = await lstat(absolute).catch(() => null);
    if (link?.isSymbolicLink()) {
      try {
        const target = resolve(dirname(absolute), await readlink(absolute));
        return await canonicalPossiblyMissingPath(target, seen);
      } catch (error) {
        // A genuine symlink cycle is unsafe to canonicalize; never fall back
        // to the link path itself, where an atomic rename would replace the
        // link. Only a racy unreadable link uses parent normalization below.
        if ((error as { code?: string }).code === "ELOOP") throw error;
      }
    }
    const parent = dirname(absolute);
    if (parent === absolute) return absolute;
    return join(await canonicalPossiblyMissingPath(parent, seen), basename(absolute));
  }
}

/** Resolve symlinks on the file itself when it exists, and across any missing suffix when it does not. */
export async function canonicalTodoPath(path: string): Promise<string> {
  return canonicalPossiblyMissingPath(path);
}

/**
 * Where a project root's tasks live: a root resolving to `~` aliases the inbox,
 * while `~/.paseo` (Paseo's own home) and a missing root have no list at all.
 */
async function classifyRoot(
  root: string | undefined,
): Promise<{ kind: "home" | "none" } | { kind: "project"; canonical: string }> {
  if (!root) return { kind: "none" };
  const [canonical, { home, paseo }] = await Promise.all([canonicalDir(root), canonicalHomeDirs()]);
  if (canonical === home) return { kind: "home" };
  if (canonical === paseo) return { kind: "none" };
  return { kind: "project", canonical };
}

/**
 * Every physical TODO.md the plugin cares about: the inbox plus one per valid
 * project (unsorted). Projects rooted at `~`/`~/.paseo` or without a root are
 * excluded; home-rooted ones are reported in `homeProjectIds` so callers can
 * alias them to the inbox. Shared by the list handler and the reminder scanner.
 */
export async function resolveTodoTargets(paseo: PaseoApi): Promise<{
  canonicalInboxPath: string;
  projects: TodoTarget[];
  homeProjectIds: string[];
}> {
  const { projects } = await withTimeout(
    paseo.projects.list(),
    PROJECTS_TIMEOUT_MS,
    "Timed out listing projects",
  );
  const [canonicalInboxPath, classified] = await Promise.all([
    canonicalTodoPath(INBOX_FILE),
    Promise.all(
      projects.map(async (project) => {
        const root = await classifyRoot(project.projectRootPath);
        if (root.kind !== "project") return { project, kind: root.kind, target: null };
        const path = join(project.projectRootPath, "TODO.md");
        const target: TodoTarget = {
          projectId: project.projectId,
          label: projectLabel(project),
          path,
          // A malformed cyclic link must not take down every other list; it
          // surfaces as this file's read error instead.
          canonicalPath: await canonicalTodoPath(path).catch(() => join(root.canonical, "TODO.md")),
        };
        return { project, kind: root.kind, target };
      }),
    ),
  ]);
  return {
    canonicalInboxPath,
    projects: classified.flatMap(({ target }) => (target ? [target] : [])),
    homeProjectIds: classified
      .filter(({ kind }) => kind === "home")
      .map(({ project }) => project.projectId),
  };
}

async function resolvePath(
  paseo: PaseoApi,
  projectId: string | null,
  projectList?: Project[],
): Promise<string> {
  if (projectId === null) return INBOX_FILE;
  if (projectId === "") throw new Error("Project not found");
  // Bounded so a hung daemon call cannot stall the mutation queue forever.
  const projects =
    projectList ??
    (await withTimeout(
      paseo.projects.list(),
      PROJECTS_TIMEOUT_MS,
      "Timed out looking up the project",
    )).projects;
  const project = projects.find((item) => item.projectId === projectId);
  const root = await classifyRoot(project?.projectRootPath);
  // A workspace rooted at `~` (or a symlink to it) uses the inbox list.
  if (root.kind === "home") return INBOX_FILE;
  if (!project || root.kind === "none") throw new Error("Project not found");
  return join(project.projectRootPath, "TODO.md");
}

/**
 * All mutations run one at a time, in call order. Each one is a
 * read-modify-write of a TODO.md, so interleaving two of them (even through
 * different project ids aliasing the same file) would silently drop a change.
 */
let mutationQueue: Promise<unknown> = Promise.resolve();

function queueMutation<T>(job: () => Promise<T>): Promise<T> {
  const run = mutationQueue.then(job);
  mutationQueue = run.catch(() => {});
  return run;
}

/** `transform` returns the new content, or `null` to leave the file untouched. */
function mutateTodoFile(
  paseo: PaseoApi,
  projectId: string | null,
  transform: (existing: string) => string | null,
): Promise<{ ok: boolean }> {
  return queueMutation(async () => {
    const path = await resolvePath(paseo, projectId);
    const next = transform(await readText(path));
    if (next !== null) await writeText(path, next);
    return { ok: true };
  });
}

export async function listTodosHandler(
  _input: RpcInput<typeof listTodos>,
  { paseo }: PluginHandlerContext,
) {
  const [targets, { entries }] = await Promise.all([
    resolveTodoTargets(paseo),
    withTimeout(paseo.workspaces.list(), PROJECTS_TIMEOUT_MS, "Timed out listing workspaces"),
  ]);

  const activeWorkspaceByProject = new Map<string, string>();
  const workspaceNameById = new Map<string, string>();
  for (const entry of entries) {
    if (entry.archivingAt || entry.internal) continue;
    // Match the client's `title || name` precedence for the display label.
    const workspaceLabel = entry.title || entry.name;
    if (workspaceLabel) workspaceNameById.set(entry.id, workspaceLabel);
    if (entry.background) continue;
    if (!activeWorkspaceByProject.has(entry.projectId)) {
      activeWorkspaceByProject.set(entry.projectId, entry.id);
    }
  }

  // Files that fail to read degrade to an empty list carrying the error,
  // so one bad TODO.md cannot take down every other list.
  type FileItems = { items: TodoItem[]; error?: string };
  const reads = new Map<string, Promise<FileItems>>();
  const loadItems = (path: string, key: string): Promise<FileItems> => {
    let pending = reads.get(key);
    if (!pending) {
      pending = readText(path)
        .then(
          (source): FileItems => ({
            items: parseItems(source).map((item) => {
              const liveLabel = item.workspaceId
                ? workspaceNameById.get(item.workspaceId)
                : undefined;
              return liveLabel && liveLabel !== item.workspaceLabel
                ? { ...item, workspaceLabel: liveLabel }
                : item;
            }),
          }),
        )
        .catch((error: unknown): FileItems => ({ items: [], error: messageOf(error) }));
      reads.set(key, pending);
    }
    return pending;
  };

  const validProjects = [...targets.projects].sort((a, b) => {
    const aActive = activeWorkspaceByProject.has(a.projectId) ? 0 : 1;
    const bActive = activeWorkspaceByProject.has(b.projectId) ? 0 : 1;
    return aActive - bActive || a.label.localeCompare(b.label);
  });

  const [inboxLoad, projectFiles] = await Promise.all([
    loadItems(INBOX_FILE, targets.canonicalInboxPath),
    Promise.all(
      validProjects.map(async (target) => {
        const loaded = await loadItems(target.path, target.canonicalPath);
        return {
          projectId: target.projectId,
          workspaceId: activeWorkspaceByProject.get(target.projectId) ?? null,
          label: target.label,
          path: target.path,
          canonicalPath: target.canonicalPath,
          items: loaded.items,
          error: loaded.error,
        };
      }),
    ),
  ]);

  return {
    inbox: {
      projectId: null,
      workspaceId: null,
      label: "Inbox",
      path: INBOX_FILE,
      canonicalPath: targets.canonicalInboxPath,
      items: inboxLoad.items,
      error: inboxLoad.error,
    },
    projects: projectFiles,
    homeProjectIds: targets.homeProjectIds,
  };
}

export async function addTodoHandler(
  { projectId, text }: RpcInput<typeof addTodo>,
  { paseo }: PluginHandlerContext,
) {
  // A task is one line; embedded newlines would otherwise inject extra items.
  // U+2028/U+2029 count too: CHECKBOX's `.` does not match them.
  const task = normalizeTaskText(text);
  if (!task) throw new Error("Task text cannot be empty");
  return mutateTodoFile(paseo, projectId, (existing) => {
    const lines = splitLines(existing);
    const last = lines[lines.length - 1];
    // Reuse the last line's ending, else the file's dominant one (`\n` if empty).
    const eol = last?.eol || dominantEol(lines);
    const separator = last && !last.eol ? eol : "";
    return `${existing}${separator}- [ ] ${task}${eol}`;
  });
}

export async function toggleTodoHandler(
  { projectId, index, text }: RpcInput<typeof toggleTodo>,
  { paseo }: PluginHandlerContext,
) {
  return mutateTodoFile(paseo, projectId, (existing) => {
    const lines = splitLines(existing);
    const { line, match } = locateLine(lines, index, text);
    lines[line].text = `${match[1]}${match[2] === " " ? "x" : " "}${match[3]}${match[4]}`;
    return joinLines(lines);
  });
}

export async function editTodoHandler(
  { projectId, index, text, newText }: RpcInput<typeof editTodo>,
  { paseo }: PluginHandlerContext,
) {
  const task = normalizeTaskText(newText);
  if (!task) throw new Error("Task text cannot be empty");
  return mutateTodoFile(paseo, projectId, (existing) => {
    const lines = splitLines(existing);
    const { line, match } = locateLine(lines, index, text);
    if (match[4].trim() === task) return null; // No-op edit leaves the file alone.
    lines[line].text = `${match[1]}${match[2]}${match[3]}${task}`;
    return joinLines(lines);
  });
}

export async function noteTodoHandler(
  { projectId, index, text, note }: RpcInput<typeof noteTodo>,
  { paseo }: PluginHandlerContext,
) {
  const next = normalizeNoteText(note);
  return mutateTodoFile(paseo, projectId, (existing) => {
    const lines = splitLines(existing);
    const { line } = locateLine(lines, index, text);
    const end = noteBlockEnd(lines, line);
    const block = lines.slice(line + 1, end);
    const linkLine = block.find((entry) => parseWorkspaceLink(entry.text) !== null);
    const current = block
      .filter((entry) => parseWorkspaceLink(entry.text) === null)
      .map((entry) => noteText(entry.text))
      .filter(Boolean)
      .join("\n");
    if (current === next) return null; // No-op leaves the file alone.
    // Reuse the task's own indent + line ending; an unterminated task line gets
    // the file's dominant ending so the note lines can follow it. Indents only
    // ever inherit plain spaces/tabs, not exotic whitespace.
    const indent = `${lines[line].text.match(/^[ \t]*/)![0]}  `;
    const eol = lines[line].eol || dominantEol(lines);
    const replacement: Line[] = [];
    if (linkLine) {
      replacement.push({ text: linkLine.text, eol: linkLine.eol || eol });
    }
    if (next) {
      for (const noteLine of next.split("\n")) {
        const lineText = `${indent}${noteLine}`;
        // Double literal escape prefixes so decoding never consumes user text.
        const escaped = noteLine.startsWith("\u200B") || CHECKBOX.test(lineText) || WORKSPACE_LINK.test(noteLine);
        replacement.push({ text: escaped ? `${indent}\u200B${noteLine}` : lineText, eol });
      }
    }
    if (replacement.length > 0 && !lines[line].eol) lines[line].eol = eol;
    lines.splice(line + 1, end - line - 1, ...replacement);
    return joinLines(lines);
  });
}

export async function linkTodoHandler(
  { projectId, index, text, workspaceId, workspaceLabel }: RpcInput<typeof linkTodo>,
  { paseo }: PluginHandlerContext,
) {
  const marker =
    workspaceId !== null ? formatWorkspaceLink(workspaceId, workspaceLabel) : null;
  return mutateTodoFile(paseo, projectId, (existing) => {
    const lines = splitLines(existing);
    const { line } = locateLine(lines, index, text);
    const end = noteBlockEnd(lines, line);
    const block = lines.slice(line + 1, end);
    const linkLines = block.filter((entry) => parseWorkspaceLink(entry.text) !== null);
    const rest = block.filter((entry) => parseWorkspaceLink(entry.text) === null);
    if (marker === null) {
      if (linkLines.length === 0) return null; // Already unlinked.
      const hasNote = rest.some((entry) => noteText(entry.text) !== "");
      lines.splice(line + 1, end - line - 1, ...(hasNote ? rest : []));
      return joinLines(lines);
    }
    const indent = `${lines[line].text.match(/^[ \t]*/)![0]}  `;
    const markerText = `${indent}${marker}`;
    if (linkLines.length === 1 && block[0] === linkLines[0] && linkLines[0].text === markerText) {
      return null; // No-op leaves the file alone.
    }
    const eol = lines[line].eol || dominantEol(lines);
    if (!lines[line].eol) lines[line].eol = eol;
    lines.splice(line + 1, end - line - 1, { text: markerText, eol }, ...rest);
    return joinLines(lines);
  });
}

export async function removeTodoHandler(
  { projectId, index, text }: RpcInput<typeof removeTodo>,
  { paseo }: PluginHandlerContext,
) {
  return mutateTodoFile(paseo, projectId, (existing) => {
    const lines = splitLines(existing);
    const { line } = locateLine(lines, index, text);
    // A removed task takes the indented note lines under it along.
    lines.splice(line, noteBlockEnd(lines, line) - line);
    return joinLines(lines);
  });
}

/**
 * Splice a moved block (task line + its note lines) into `lines` so its task
 * lands before the item at `itemIndex` (`>=` the item count appends). Line
 * endings are repaired at the seams: an unterminated neighbor gets the file's
 * dominant ending, and a moved block that was the file's unterminated tail
 * gets one too when it no longer ends the file.
 */
function insertBlock(lines: Line[], block: Line[], itemIndex: number): void {
  const position = itemLine(lines, itemIndex);
  if (position >= lines.length) {
    const previous = lines[lines.length - 1];
    if (previous && !previous.eol) previous.eol = dominantEol(lines);
    lines.push(...block);
    // A block filling an empty file still ends with a newline, like addTodo.
    if (lines.length === block.length) {
      const last = lines[lines.length - 1];
      if (last && !last.eol) last.eol = dominantEol(lines);
    }
    return;
  }
  const last = block[block.length - 1];
  if (!last.eol) last.eol = dominantEol(lines);
  lines.splice(position, 0, ...block);
}

/** Reorder inside one file; `toIndex` counts items before the removal. */
function moveWithin(
  existing: string,
  index: number,
  text: string,
  toIndex: number,
): string | null {
  const lines = splitLines(existing);
  const { line } = locateLine(lines, index, text);
  const total = lines.reduce((count, { text: lineText }) => count + (CHECKBOX.test(lineText) ? 1 : 0), 0);
  const at = Math.min(toIndex, total);
  const landing = at > index ? at - 1 : at;
  if (landing === index) return null; // Already there.
  const block = lines.splice(line, noteBlockEnd(lines, line) - line);
  insertBlock(lines, block, landing);
  return joinLines(lines);
}

export async function moveTodoHandler(
  { projectId, index, text, toProjectId, toIndex }: RpcInput<typeof moveTodo>,
  { paseo }: PluginHandlerContext,
) {
  return queueMutation(async () => {
    // Resolve both endpoints from one daemon snapshot instead of issuing two
    // independent projects.list calls for every cross-list move.
    const projects =
      projectId !== null || toProjectId !== null
        ? (await withTimeout(
            paseo.projects.list(),
            PROJECTS_TIMEOUT_MS,
            "Timed out looking up the project",
          )).projects
        : undefined;
    const [fromPath, toPath] = await Promise.all([
      resolvePath(paseo, projectId, projects),
      resolvePath(paseo, toProjectId, projects),
    ]);
    const [fromCanonical, toCanonical] = await Promise.all([
      canonicalTodoPath(fromPath),
      canonicalTodoPath(toPath),
    ]);
    if (fromCanonical === toCanonical) {
      // Same file (possibly via project ids aliasing one path): plain reorder.
      const next = moveWithin(await readText(fromPath), index, text, toIndex);
      if (next !== null) await writeText(fromPath, next);
      return { ok: true };
    }
    const [source, target] = await Promise.all([readText(fromPath), readText(toPath)]);
    const lines = splitLines(source);
    const { line } = locateLine(lines, index, text);
    const block = lines.splice(line, noteBlockEnd(lines, line) - line);
    const targetLines = splitLines(target);
    // Adopt the destination's line endings so a move never leaves them mixed.
    if (targetLines.some((entry) => entry.eol)) {
      const eol = dominantEol(targetLines);
      for (const entry of block) {
        if (entry.eol) entry.eol = eol;
      }
    }
    insertBlock(targetLines, block, toIndex);
    // Write the destination first: a crash between the two writes leaves the
    // task duplicated, never lost.
    await writeText(toPath, joinLines(targetLines));
    await writeText(fromPath, joinLines(lines));
    return { ok: true };
  });
}
