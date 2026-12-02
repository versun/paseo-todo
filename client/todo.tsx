import type {
  PluginButtonContentProps,
  PluginButtonRegistration,
  PluginClientContext,
  PluginScreenProps,
  PluginSidebarItemProps,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { usePaseo, useRpc, useWorkspace } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, SidebarRow, TextInput } from "@getpaseo/plugin/client/ui";
import {
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  Animated,
  Easing,
  KeyboardAvoidingView,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ScrollView as NativeScrollView,
  type StyleProp,
  type TextInput as NativeTextInput,
  type ViewStyle,
} from "react-native";
import {
  addTodo,
  bucketScheduledTodos,
  buildCalendarMonth,
  collectScheduledTodos,
  computeDropTarget,
  createHorizontalDragScroll,
  createLongPressDrag,
  defaultReminderTimeForDate,
  editTodo,
  eventPoint,
  formatCalendarMonthTitle,
  formatReminderLabel,
  formatTimeHHMM,
  linkTodo,
  listTodos,
  localDueAt,
  messageOf,
  moveInData,
  moveTodo,
  normalizeNoteText,
  normalizeReminderDueAt,
  normalizeTaskText,
  noteTodo,
  parseReminder,
  parseTimeInput,
  reminderQuickPresets,
  reminderUrgency,
  removeTodo,
  replaceTaskTitle,
  setTaskReminder,
  shiftCalendarMonth,
  stepReminderTime,
  stripReminder,
  taskDisplayTitle,
  toggleTodo,
  updateFile,
  visibleTodoFiles,
  wheelDeltaToHorizontalPx,
  type ActiveDrop,
  type DragPointEvent,
  type DragZoneRect,
  type ScheduledTodoEntry,
  type TodoFile,
  type TodoItem,
  type TodoListData,
} from "../shared/todo";

const LIST_KEY = ["todo", "list"];
const MUTATION_KEY = ["todo", "mutation"];
const POLL_MS = 2000;
const COLLAPSE_DELAY_MS = 150;
const INBOX_TARGET = { projectId: null, label: "Inbox" };
const PANEL_GUTTER = 12;

type TodoTheme = PluginScreenProps["theme"];
type TodoTarget = Pick<TodoFile, "projectId" | "label">;
type FilterMode = "all" | "inbox" | "projects" | "reminders";
type WorkspaceRef = { projectId: string; projectRootPath: string };
type WorkspaceBinding = { id: string; label: string };

const dataListeners = new Set<(data: TodoListData) => void>();
let latestTodoData: TodoListData | undefined;
let lastFetchAt = 0;
let activeMutations = 0;
// Bumped when a mutation starts so a fetch that began earlier cannot publish
// pre-mutation data once the mutation settles.
let mutationEpoch = 0;
let recheckPills: (() => void) | null = null;

// A failing listener (e.g. pill registration) must not fail the caller or
// starve the listeners after it.
function notifyListeners<T>(listeners: ReadonlySet<(value: T) => void>, value: T, label: string) {
  for (const listener of listeners) {
    try {
      listener(value);
    } catch (error) {
      console.error(`[todo] ${label} listener failed`, error);
    }
  }
}

function publishTodoData(data: TodoListData) {
  latestTodoData = data;
  notifyListeners(dataListeners, data, "data");
}

export function refreshTodoPills() {
  recheckPills?.();
}

type PaseoApi = PluginClientContext["paseo"];

/* Minimal DOM shapes (the tsconfig has no DOM lib): just what the web-only
 * mouse-scroll hook touches. */
type DomEventListener = (event: unknown) => void;
type DomEventTarget = {
  addEventListener(
    type: string,
    listener: DomEventListener,
    options?: boolean | { passive?: boolean },
  ): void;
  removeEventListener(
    type: string,
    listener: DomEventListener,
    options?: boolean | { passive?: boolean },
  ): void;
};
type DomMouseEvent = {
  button: number;
  buttons?: number;
  clientX: number;
  stopPropagation(): void;
  preventDefault(): void;
};
type DomWheelEvent = {
  deltaX: number;
  deltaY: number;
  deltaMode: number;
  ctrlKey?: boolean;
  preventDefault(): void;
};
type DomScroller = DomEventTarget & {
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
};

/**
 * Desktop-web horizontal scrolling for a horizontal ScrollView. React Native
 * Web scrollers only scroll natively for touch drags, trackpad deltaX and
 * shift+wheel: a plain mouse has no way to scroll when the indicator is
 * hidden. Adds vertical-wheel translation and mouse drag-to-scroll (via
 * `createHorizontalDragScroll`), only while the scroller actually overflows.
 * No-op off the DOM web.
 */
function useHorizontalMouseScroll(ref: { current: NativeScrollView | null }) {
  useEffect(() => {
    const host = globalThis as { document?: DomEventTarget; window?: DomEventTarget };
    const doc = host.document;
    if (!doc) return;
    const node = ref.current as unknown as {
      getScrollableNode?: () => unknown;
    } | null;
    const raw = typeof node?.getScrollableNode === "function" ? node.getScrollableNode() : node;
    const element = raw as Partial<DomScroller> | null | undefined;
    if (
      !element ||
      typeof element.addEventListener !== "function" ||
      typeof element.removeEventListener !== "function" ||
      typeof element.scrollLeft !== "number" ||
      typeof element.scrollWidth !== "number" ||
      typeof element.clientWidth !== "number"
    ) {
      return;
    }
    const scroller = element as DomScroller;
    const canScroll = () => scroller.scrollWidth > scroller.clientWidth + 1;
    const drag = createHorizontalDragScroll({
      canScroll,
      scrollBy: (deltaX) => {
        scroller.scrollLeft += deltaX;
      },
    });

    const onWheel: DomEventListener = (event) => {
      if (!canScroll()) return;
      const wheel = event as DomWheelEvent;
      const delta = wheelDeltaToHorizontalPx(wheel, scroller.clientWidth);
      if (delta === null) return;
      wheel.preventDefault();
      scroller.scrollLeft += delta;
    };
    const onMouseDown: DomEventListener = (event) => {
      drag.down(event as DomMouseEvent);
    };
    const onMouseMove: DomEventListener = (event) => {
      const mouse = event as DomMouseEvent;
      if (drag.move(mouse)) mouse.preventDefault();
    };
    const onMouseUp: DomEventListener = () => {
      drag.up();
    };
    const onClickCapture: DomEventListener = (event) => {
      if (!drag.shouldSuppressClick()) return;
      const mouse = event as DomMouseEvent;
      mouse.stopPropagation();
      mouse.preventDefault();
    };

    scroller.addEventListener("wheel", onWheel, { passive: false });
    scroller.addEventListener("mousedown", onMouseDown);
    doc.addEventListener("mousemove", onMouseMove);
    doc.addEventListener("mouseup", onMouseUp);
    host.window?.addEventListener("blur", onMouseUp);
    scroller.addEventListener("click", onClickCapture, true);
    return () => {
      drag.dispose();
      scroller.removeEventListener("wheel", onWheel);
      scroller.removeEventListener("mousedown", onMouseDown);
      doc.removeEventListener("mousemove", onMouseMove);
      doc.removeEventListener("mouseup", onMouseUp);
      host.window?.removeEventListener("blur", onMouseUp);
      scroller.removeEventListener("click", onClickCapture, true);
    };
  }, [ref]);
}

type WorkspaceDirEntry = WorkspaceRef & { archivingAt: string | null };

/** "archived" covers both archiving-in-progress and fully removed. */
type BoundWorkspaceStatus = "unknown" | "active" | "archived";

// Real-time workspace directory shared by every surface. `workspaces.list`
// only returns live workspaces, so once the first snapshot lands a missing id
// means the workspace was archived or deleted.
const workspaceDirEntries = new Map<string, WorkspaceDirEntry>();
const workspaceDirListeners = new Set<() => void>();
let workspaceDirReady = false;
let workspaceDirRefs = 0;
let workspaceDirStop: (() => void) | null = null;

function notifyWorkspaceDir() {
  notifyListeners(workspaceDirListeners, undefined, "workspace");
}

/** The entry for a workspace that can still be opened; null while archiving or gone. */
function activeWorkspaceEntry(id: string): WorkspaceRef | null {
  const entry = workspaceDirEntries.get(id);
  return entry && !entry.archivingAt
    ? { projectId: entry.projectId, projectRootPath: entry.projectRootPath }
    : null;
}

function boundWorkspaceStatus(id: string): BoundWorkspaceStatus {
  const entry = workspaceDirEntries.get(id);
  if (entry) return entry.archivingAt ? "archived" : "active";
  return workspaceDirReady ? "archived" : "unknown";
}

function subscribeWorkspaceDir(listener: () => void): () => void {
  workspaceDirListeners.add(listener);
  return () => {
    workspaceDirListeners.delete(listener);
  };
}

function startWorkspaceDirectory(paseo: PaseoApi): () => void {
  let stopped = false;
  let sub: { release(): Promise<void> } | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;

  const observe = () => {
    void paseo.workspaces
      .list({ includeBackground: true, subscribe: {} })
      .then(({ subscription }) => {
        if (stopped) {
          void subscription.release();
          return;
        }
        sub = subscription;
        subscription.subscribe({
          snapshot: ({ entries }) => {
            workspaceDirEntries.clear();
            for (const ws of entries) {
              workspaceDirEntries.set(ws.id, {
                projectId: ws.projectId,
                projectRootPath: ws.projectRootPath,
                archivingAt: ws.archivingAt ?? null,
              });
            }
            workspaceDirReady = true;
            notifyWorkspaceDir();
          },
          update: (message) => {
            if (message.type !== "workspace_update") return;
            const update = message.payload;
            if (update.kind === "remove") {
              workspaceDirEntries.delete(update.id);
            } else {
              workspaceDirEntries.set(update.workspace.id, {
                projectId: update.workspace.projectId,
                projectRootPath: update.workspace.projectRootPath,
                archivingAt: update.workspace.archivingAt ?? null,
              });
            }
            notifyWorkspaceDir();
          },
        });
      })
      .catch((error: unknown) => {
        if (stopped) return;
        console.error("[todo] workspace observation failed", error);
        // Transient failure (e.g. reconnecting): keep retrying so bound
        // workspaces are not permanently reported as archived.
        retry = setTimeout(observe, POLL_MS * 5);
      });
  };
  observe();

  return () => {
    stopped = true;
    if (retry) clearTimeout(retry);
    void sub?.release();
  };
}

/** Refcounted so the directory subscription lives only while observed. */
function acquireWorkspaceDirectory(paseo: PaseoApi): () => void {
  if (workspaceDirRefs === 0) workspaceDirStop = startWorkspaceDirectory(paseo);
  workspaceDirRefs += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    workspaceDirRefs -= 1;
    if (workspaceDirRefs === 0) {
      workspaceDirStop?.();
      workspaceDirStop = null;
      // Nobody keeps the directory current from here on, so a later observer
      // must wait for a fresh snapshot instead of trusting these entries.
      workspaceDirEntries.clear();
      workspaceDirReady = false;
    }
  };
}

const noopSubscribe = () => () => {};

/** Live status of a todo's bound workspace. `useWorkspace` only works inside
 * workspace panels, so rows subscribe to the shared directory instead. */
function useBoundWorkspaceStatus(id: string | null): BoundWorkspaceStatus {
  const paseo = usePaseo();
  useEffect(() => (id ? acquireWorkspaceDirectory(paseo) : undefined), [paseo, id]);
  return useSyncExternalStore(
    id ? subscribeWorkspaceDir : noopSubscribe,
    () => (id ? boundWorkspaceStatus(id) : "unknown"),
    () => "unknown",
  );
}

function openCount(files: TodoFile[]) {
  return files.reduce((sum, file) => sum + file.items.filter((item) => !item.done).length, 0);
}

/**
 * The QueryClient of any mounted surface, captured so the pill-side poll can
 * write fresh data into the shared cache (otherwise an open surface would
 * show stale rows until its own tick after e.g. a `/todo` add).
 */
let todoQueryClient: QueryClient | null = null;

/** Mirror the latest render value into a ref, for callbacks fired later. */
function useLatest<T>(value: T) {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}

const NOW_INTERVAL_MS = 30_000;
let nowValue = Date.now();
let nowTimer: ReturnType<typeof setInterval> | null = null;
const nowListeners = new Set<() => void>();

function subscribeNow(listener: () => void) {
  if (nowListeners.size === 0) {
    nowValue = Date.now();
    nowTimer = setInterval(() => {
      nowValue = Date.now();
      notifyListeners(nowListeners, undefined, "clock");
    }, NOW_INTERVAL_MS);
  }
  nowListeners.add(listener);
  return () => {
    nowListeners.delete(listener);
    if (nowListeners.size === 0 && nowTimer !== null) {
      clearInterval(nowTimer);
      nowTimer = null;
    }
  };
}

const getNow = () => nowValue;

/** Shared minute-granularity clock for reminder chips and schedules. */
function useNow(enabled = true): number {
  return useSyncExternalStore(enabled ? subscribeNow : noopSubscribe, getNow, getNow);
}

/**
 * Whether the earliest of the chronologically sorted `entries` is already due.
 * Re-renders the caller only when that flips, not on every clock tick.
 */
function useHasOverdue(entries: readonly ScheduledTodoEntry[]): boolean {
  const earliest = entries[0]?.dueAt;
  const isOverdue = () => earliest !== undefined && earliest <= nowValue;
  return useSyncExternalStore(
    earliest === undefined ? noopSubscribe : subscribeNow,
    isOverdue,
    isOverdue,
  );
}

/** Polling pauses while a mutation is in flight so a poll cannot revert an optimistic edit. */
function useTodoList() {
  const list = useRpc(listTodos);
  const queryClient = useQueryClient();
  todoQueryClient = queryClient;
  const mutating = useIsMutating({ mutationKey: MUTATION_KEY }) > 0;
  return useQuery({
    queryKey: LIST_KEY,
    queryFn: async () => {
      lastFetchAt = Date.now();
      const epoch = mutationEpoch;
      const data = await list({});
      if (activeMutations === 0 && epoch === mutationEpoch) {
        publishTodoData(data);
        return data;
      }
      // A mutation began after this fetch started: its optimistic state is
      // newer than this response, so keep it and let the settle-invalidation
      // refetch the truth.
      return latestTodoData ?? data;
    },
    initialData: () => latestTodoData,
    refetchInterval: mutating ? false : POLL_MS,
  });
}

function useTodoMutation<Input>(
  mutationFn: (input: Input) => Promise<unknown>,
  optimistic: (data: TodoListData | undefined, input: Input) => TodoListData | undefined,
  setError: (error: string | null) => void,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: MUTATION_KEY,
    mutationFn,
    onMutate: async (input: Input) => {
      activeMutations += 1;
      mutationEpoch += 1;
      await queryClient.cancelQueries({ queryKey: LIST_KEY });
      queryClient.setQueryData<TodoListData>(LIST_KEY, (prev) => {
        const next = optimistic(prev, input);
        if (next && next !== prev) publishTodoData(next);
        return next;
      });
    },
    onSuccess: () => setError(null),
    onError: (cause) => setError(messageOf(cause)),
    // Refetch only after the last overlapping mutation (this one still counts
    // as pending inside onSettled); an earlier refetch would flash back the
    // optimistic edits still in flight. A failed edit is undone here.
    onSettled: () => {
      activeMutations = Math.max(0, activeMutations - 1);
      if (queryClient.isMutating({ mutationKey: MUTATION_KEY }) !== 1) return;
      void queryClient.invalidateQueries({ queryKey: LIST_KEY });
      // Invalidation only refetches when a mounted surface observes the list
      // query; without one the pills would stay stale, so force the pill poll.
      const observed =
        (queryClient.getQueryCache().find({ queryKey: LIST_KEY })?.observers.length ?? 0) > 0;
      if (!observed) recheckPills?.();
    },
  });
}

function useTodos() {
  const query = useTodoList();
  const [actionError, setActionError] = useState<string | null>(null);
  const addRpc = useRpc(addTodo);
  const toggleRpc = useRpc(toggleTodo);
  const editRpc = useRpc(editTodo);
  const noteRpc = useRpc(noteTodo);
  const linkRpc = useRpc(linkTodo);
  const removeRpc = useRpc(removeTodo);
  const moveRpc = useRpc(moveTodo);

  const add = useTodoMutation(
    addRpc,
    (data, { projectId, text }) =>
      updateFile(data, projectId, (items) => [
        ...items,
        { index: items.length, text, done: false, note: "", workspaceId: null, workspaceLabel: null },
      ]),
    setActionError,
  );
  const toggle = useTodoMutation(
    toggleRpc,
    (data, { projectId, index }) =>
      updateFile(data, projectId, (items) =>
        items.map((item) => (item.index === index ? { ...item, done: !item.done } : item)),
      ),
    setActionError,
  );
  const edit = useTodoMutation(
    editRpc,
    (data, { projectId, index, newText }) =>
      updateFile(data, projectId, (items) =>
        items.map((item) => (item.index === index ? { ...item, text: newText } : item)),
      ),
    setActionError,
  );
  const setNote = useTodoMutation(
    noteRpc,
    (data, { projectId, index, note }) =>
      updateFile(data, projectId, (items) =>
        items.map((item) => (item.index === index ? { ...item, note } : item)),
      ),
    setActionError,
  );
  const link = useTodoMutation(
    linkRpc,
    (data, { projectId, index, workspaceId, workspaceLabel }) =>
      updateFile(data, projectId, (items) =>
        items.map((item) =>
          item.index === index
            ? {
                ...item,
                workspaceId,
                workspaceLabel: workspaceId ? (workspaceLabel ?? workspaceId) : null,
              }
            : item,
        ),
      ),
    setActionError,
  );
  const remove = useTodoMutation(
    removeRpc,
    (data, { projectId, index }) =>
      updateFile(data, projectId, (items) => items.filter((item) => item.index !== index)),
    setActionError,
  );
  const move = useTodoMutation(moveRpc, moveInData, setActionError);

  return {
    data: query.data,
    error: actionError ?? (query.error ? messageOf(query.error) : null),
    add: (projectId: string | null, text: string) =>
      add.mutateAsync({ projectId, text: normalizeTaskText(text) }),
    toggle: (file: TodoFile, index: number, text: string) =>
      toggle.mutate({ projectId: file.projectId, index, text }),
    edit: (file: TodoFile, index: number, text: string, newText: string) =>
      edit.mutate({
        projectId: file.projectId,
        index,
        text,
        newText: normalizeTaskText(newText),
      }),
    setNote: (file: TodoFile, index: number, text: string, note: string) =>
      setNote.mutate({
        projectId: file.projectId,
        index,
        text,
        note: normalizeNoteText(note),
      }),
    link: (file: TodoFile, index: number, text: string, workspace: WorkspaceBinding | null) =>
      link.mutate({
        projectId: file.projectId,
        index,
        text,
        workspaceId: workspace?.id ?? null,
        workspaceLabel: workspace?.label ?? null,
      }),
    remove: (file: TodoFile, index: number, text: string) =>
      remove.mutate({ projectId: file.projectId, index, text }),
    move: (from: TodoFile, index: number, text: string, to: TodoFile, toIndex: number) =>
      move.mutate({ projectId: from.projectId, index, text, toProjectId: to.projectId, toIndex }),
  };
}

type TodoActions = ReturnType<typeof useTodos>;

type DragGroup = "open" | "done";

/** A measured drop area: a single item row, or a section's whole card ("end"). */
type DragZone = {
  kind: "row" | "end";
  group: DragGroup;
  file: TodoFile;
  item: TodoItem | null;
  view: View;
};

type ZoneRect = DragZone & DragZoneRect & { key: string };

type ActiveDrag = { key: string; file: TodoFile; item: TodoItem; group: DragGroup };

type TodoDragContextValue = {
  dragging: ActiveDrag | null;
  register(key: string, get: () => DragZone | null): () => void;
  armDrag(key: string, pageX: number, pageY: number): void;
  shouldIgnorePress(): boolean;
};

const TodoDragContext = createContext<TodoDragContextValue | null>(null);

function measureWindow(view: View): Promise<{ x: number; y: number; w: number; h: number } | null> {
  return new Promise((resolve) => {
    try {
      view.measureInWindow((x, y, w, h) => resolve({ x, y, w, h }));
    } catch {
      resolve(null);
    }
  });
}

/**
 * Drag-and-drop for the todo rows of one surface. Rows arm on a long press,
 * after which the surface container owns the responder (above the ScrollView,
 * refusing termination so scrolling cannot steal the gesture); zones are
 * measured once per drag and re-measured whenever the registry changes (e.g. a
 * poll landing mid-drag). Drops report a source item plus the destination file
 * and `toIndex` understood by `todo.move`.
 */
function TodoDragProvider({
  theme,
  onDrop,
  children,
}: {
  theme: TodoTheme;
  onDrop: (
    source: { file: TodoFile; item: TodoItem },
    target: { file: TodoFile; toIndex: number },
  ) => void;
  children: ReactNode;
}) {
  const [drag, setDrag] = useState<ActiveDrag | null>(null);
  const [drop, setDrop] = useState<ActiveDrop | null>(null);
  const [ghostFrame, setGhostFrame] = useState<{ x: number; w: number } | null>(null);
  const [containerXY, setContainerXY] = useState({ x: 0, y: 0 });
  const zones = useRef(new Map<string, () => DragZone | null>());
  const zonesVersion = useRef(0);
  const measuredVersion = useRef(-1);
  const zoneRects = useRef<ZoneRect[]>([]);
  const containerRef = useRef<View>(null);
  const containerXYRef = useRef({ x: 0, y: 0 });
  const pointer = useRef({ x: 0, y: 0 });
  const pointerY = useRef(new Animated.Value(0)).current;
  const dragRef = useRef<ActiveDrag | null>(null);
  const dropRef = useRef<ActiveDrop | null>(null);
  const onDropRef = useLatest(onDrop);

  const refreshRects = useCallback(async (group: DragGroup) => {
    const entries: { key: string; zone: DragZone }[] = [];
    for (const [key, get] of zones.current) {
      const zone = get();
      if (zone && zone.group === group) entries.push({ key, zone });
    }
    const rects = await Promise.all(
      entries.map(async ({ key, zone }) => {
        const rect = await measureWindow(zone.view);
        return rect ? { key, ...zone, ...rect } : null;
      }),
    );
    if (!dragRef.current) return;
    zoneRects.current = rects.filter((rect): rect is ZoneRect => rect !== null);
    measuredVersion.current = zonesVersion.current;
  }, []);

  const updateFromPointer = useCallback(() => {
    if (!dragRef.current) return;
    pointerY.setValue(pointer.current.y - containerXYRef.current.y);
    const apply = () => {
      if (!dragRef.current) return;
      const next = computeDropTarget(zoneRects.current, pointer.current.y);
      const prev = dropRef.current;
      if (next?.file.path !== prev?.file.path || next?.toIndex !== prev?.toIndex || next?.y !== prev?.y) {
        dropRef.current = next;
        setDrop(next);
      }
    };
    if (measuredVersion.current !== zonesVersion.current) {
      void refreshRects(dragRef.current.group).then(apply);
      return;
    }
    apply();
  }, [pointerY, refreshRects]);

  const gesture = useMemo(
    () =>
      createLongPressDrag({
        onBegin: (key, pageX, pageY) => {
          const zone = zones.current.get(key)?.();
          if (!zone || zone.kind !== "row" || !zone.item) return false;
          const active: ActiveDrag = { key, file: zone.file, item: zone.item, group: zone.group };
          dragRef.current = active;
          pointer.current = { x: pageX, y: pageY };
          zonesVersion.current += 1;
          setDrag(active);
          const container = containerRef.current;
          if (container) {
            container.measureInWindow((cx, cy) => {
              if (dragRef.current?.key !== key) return;
              containerXYRef.current = { x: cx, y: cy };
              setContainerXY({ x: cx, y: cy });
              pointerY.setValue(pointer.current.y - cy);
              void measureWindow(zone.view).then((rect) => {
                if (rect && dragRef.current?.key === key) {
                  setGhostFrame({ x: rect.x - cx, w: rect.w });
                }
              });
            });
          }
          // Compute the drop once the fresh rects land so a quick drag still lands.
          void refreshRects(zone.group).then(updateFromPointer);
          return true;
        },
        onMove: (pageX, pageY) => {
          pointer.current = { x: pageX, y: pageY };
          updateFromPointer();
        },
        onEnd: (commit) => {
          const active = dragRef.current;
          const target = dropRef.current;
          dragRef.current = null;
          dropRef.current = null;
          zoneRects.current = [];
          measuredVersion.current = -1;
          if (!active) return;
          setDrag(null);
          setDrop(null);
          setGhostFrame(null);
          if (!commit || !target) return;
          if (target.file.canonicalPath === active.file.canonicalPath) {
            const landing =
              target.toIndex > active.item.index ? target.toIndex - 1 : target.toIndex;
            if (landing === active.item.index) return; // Dropped where it already sits.
          }
          onDropRef.current(
            { file: active.file, item: active.item },
            { file: target.file, toIndex: target.toIndex },
          );
        },
      }),
    [pointerY, refreshRects, updateFromPointer],
  );

  useEffect(() => () => gesture.dispose(), [gesture]);

  const register = useCallback(
    (key: string, get: () => DragZone | null) => {
      zones.current.set(key, get);
      zonesVersion.current += 1;
      return () => {
        zones.current.delete(key);
        zonesVersion.current += 1;
        gesture.disarmZone(key);
      };
    },
    [gesture],
  );

  const value = useMemo<TodoDragContextValue>(
    () => ({
      dragging: drag,
      register,
      armDrag: gesture.arm,
      shouldIgnorePress: gesture.shouldIgnorePress,
    }),
    [drag, register, gesture],
  );

  return (
    <TodoDragContext.Provider value={value}>
      <View
        ref={containerRef}
        collapsable={false}
        style={styles.fill}
        onMoveShouldSetResponderCapture={(event) => {
          if (gesture.isDragging) return true;
          gesture.move(event);
          return false;
        }}
        onMoveShouldSetResponder={() => gesture.isDragging}
        onResponderMove={gesture.move}
        onResponderRelease={() => gesture.end(true)}
        onResponderTerminate={() => gesture.end(false)}
        onResponderTerminationRequest={() => false}
        onPointerMove={gesture.move}
        onPointerUp={() => gesture.end(true)}
        onPointerCancel={() => gesture.end(false)}
        onTouchMove={gesture.move}
        onTouchEnd={() => gesture.end(true)}
        onTouchCancel={() => gesture.end(false)}
      >
        {children}
        {drag ? (
          <View pointerEvents="none" style={StyleSheet.absoluteFill}>
            {drop ? (
              <View
                style={[
                  styles.dropLine,
                  {
                    backgroundColor: theme.colors.accent,
                    left: drop.x - containerXY.x,
                    top: drop.y - containerXY.y - 1,
                    width: drop.w,
                  },
                ]}
              />
            ) : null}
            {ghostFrame ? (
              <Animated.View
                style={[
                  styles.dragGhost,
                  {
                    left: ghostFrame.x,
                    width: ghostFrame.w,
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                    borderLeftColor: theme.colors.accent,
                    transform: [{ translateY: Animated.subtract(pointerY, 18) }],
                  },
                ]}
              >
                <Text
                  selectable={false}
                  numberOfLines={1}
                  style={[
                    styles.dragGhostText,
                    {
                      color: drag.item.done ? theme.colors.foregroundMuted : theme.colors.foreground,
                      textDecorationLine: drag.item.done ? "line-through" : "none",
                    },
                  ]}
                >
                  {taskDisplayTitle(drag.item.text)}
                </Text>
              </Animated.View>
            ) : null}
          </View>
        ) : null}
      </View>
    </TodoDragContext.Provider>
  );
}

export function TodoSidebarItem({ theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const { data } = useTodoList();
  const count = data ? openCount([data.inbox, ...data.projects]) : 0;

  return (
    <SidebarRow
      icon="ListTodo"
      active={currentScreen?.screenId === "todos"}
      onPress={() => openScreen({ screenId: "todos" })}
      trailing={count > 0 ? <CountBadge theme={theme} count={count} /> : undefined}
    />
  );
}

/** Shared bordered card shell used by sections, modals, and empty states. */
function Card({
  theme,
  style,
  children,
}: {
  theme: TodoTheme;
  style?: object;
  children: ReactNode;
}) {
  return (
    <View
      style={[
        styles.card,
        { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
        style,
      ]}
    >
      {children}
    </View>
  );
}

/** Small count pill shown next to section and group titles. */
function CountBadge({
  theme,
  count,
  danger = false,
  foreground = false,
}: {
  theme: TodoTheme;
  count: number;
  danger?: boolean;
  foreground?: boolean;
}) {
  return (
    <View style={[styles.badge, { backgroundColor: theme.colors.surface2 }]}>
      <Text
        style={[
          styles.badgeText,
          {
            color: danger
              ? theme.colors.statusDanger
              : foreground
                ? theme.colors.foreground
                : theme.colors.foregroundMuted,
          },
        ]}
      >
        {count}
      </Text>
    </View>
  );
}

/** Shared small action button used in the expanded-row action bar. */
function NoteActionButton({
  theme,
  icon,
  label,
  color,
  accessibilityLabel,
  onPress,
}: {
  theme: TodoTheme;
  icon: string;
  label: string;
  color: string;
  accessibilityLabel: string;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      hitSlop={4}
      onPress={onPress}
      style={({ pressed }) => [
        styles.noteActionButton,
        pressed && { backgroundColor: theme.colors.surface2 },
      ]}
    >
      <Icon name={icon} size={12} color={color} />
      <Text style={[styles.rowActionText, { color }]}>{label}</Text>
    </Pressable>
  );
}

function ProgressBar({ theme, done, total }: { theme: TodoTheme; done: number; total: number }) {
  return (
    <View style={[styles.progressTrack, { backgroundColor: theme.colors.surface2 }]}>
      <View
        style={[
          styles.progressFill,
          {
            width: `${total > 0 ? Math.round((done / total) * 100) : 0}%`,
            backgroundColor:
              total > 0 && done === total ? theme.colors.statusSuccess : theme.colors.accent,
          },
        ]}
      />
    </View>
  );
}

function TodoRow({
  item,
  last,
  theme,
  file,
  group,
  todos,
  showSource = false,
  draggable = true,
  currentWorkspace,
  onOpenWorkspace,
}: {
  item: TodoItem;
  last: boolean;
  theme: TodoTheme;
  file: TodoFile;
  group: DragGroup;
  todos: TodoActions;
  /** Shows a subtle source badge when rows from multiple lists are combined (Reminders view). */
  showSource?: boolean;
  /** Disabled in chronological views where list-order drag targets do not apply. */
  draggable?: boolean;
  currentWorkspace?: WorkspaceBinding;
  onOpenWorkspace?: (workspaceId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [draft, setDraft] = useState("");
  const [draftNote, setDraftNote] = useState(item.note);
  const [noteFocused, setNoteFocused] = useState(false);
  const [panelHeight, setPanelHeight] = useState(0);
  // Tracks the authoritative text/note for this row, including an optimistic
  // edit committed earlier in the same gesture before React has re-rendered.
  const currentText = useRef(item.text);
  const currentNote = useRef(item.note);
  const prevPropText = useRef(item.text);
  const prevPropNote = useRef(item.note);
  // Synchronous mirrors for active inline title editing so back-to-back
  // onSubmitEditing → onBlur (or same-tick changes) never commit twice.
  const editingTitleRef = useRef(false);
  const draftRef = useRef("");
  // The unmount cleanup sets this so an unmount blur (e.g. a removed row or
  // filter switch) can never fire a stale edit. Escape sets it too, so the
  // blur it triggers cancels the draft instead of committing it; focusing the
  // input again clears it.
  const committed = useRef(false);
  const noteCommitted = useRef(false);
  const titleInputRef = useRef<NativeTextInput>(null);
  const noteInputRef = useRef<NativeTextInput>(null);
  const expandAnim = useRef(new Animated.Value(0)).current;
  const drag = useContext(TodoDragContext);
  const openReminderPicker = useContext(ReminderPickerContext);
  const registerZone = drag?.register;
  const rowRef = useRef<View>(null);
  const zoneKey = `${file.projectId ?? "inbox"}|${group}|${item.index}`;
  const zoneData = useLatest({ file, group, item });
  const lifted = drag?.dragging?.key === zoneKey;
  const expandedRef = useLatest(expanded);
  // Focus tracked in refs (not state) so blur → focus moves within the row
  // can cancel a pending collapse without an extra render.
  const titleFocused = useRef(false);
  const noteFocusedRef = useRef(false);
  const panelPressing = useRef(false);
  const collapseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const boundWorkspaceId = item.workspaceId;
  const boundWorkspaceLabel = item.workspaceLabel ?? item.workspaceId;
  const boundWorkspaceArchived = useBoundWorkspaceStatus(boundWorkspaceId) === "archived";
  const canOpenBoundWorkspace = Boolean(
    boundWorkspaceId &&
      boundWorkspaceId !== currentWorkspace?.id &&
      onOpenWorkspace &&
      !boundWorkspaceArchived,
  );
  const reminder = useMemo(() => parseReminder(item.text), [item.text]);
  const now = useNow(reminder !== null);
  const bareText = useMemo(
    () => (reminder ? stripReminder(item.text) : ""),
    [item.text, reminder],
  );
  const displayText = bareText || item.text;
  const canRemoveReminder = bareText !== "";
  const reminderLabel = reminder ? formatReminderLabel(reminder.dueAt, now) : "";
  const reminderColor = reminder ? reminderChipColor(theme, reminder.dueAt, item.done, now) : "";

  const setDraftSync = (next: string) => {
    draftRef.current = next;
    setDraft(next);
  };

  // Idempotent: onSubmitEditing, onBlur, and panel actions can all call it, and
  // only the first call during an active title edit fires `todos.edit`.
  const commit = (): string => {
    if (!editingTitleRef.current || committed.current) return currentText.current;
    committed.current = true;
    const prev = currentText.current;
    const next = replaceTaskTitle(prev, draftRef.current);
    if (next !== prev) {
      currentText.current = next;
      todos.edit(file, item.index, prev, next);
      return next;
    }
    return prev;
  };

  const finishTitleEdit = (): string => {
    titleFocused.current = false;
    const text = commit();
    if (editingTitleRef.current) {
      editingTitleRef.current = false;
      setEditingTitle(false);
      titleInputRef.current?.blur();
    }
    return text;
  };

  const commitNote = () => {
    if (noteCommitted.current) return;
    noteCommitted.current = true;
    const next = normalizeNoteText(draftNote);
    if (next !== currentNote.current) {
      currentNote.current = next;
      todos.setNote(file, item.index, currentText.current, next);
    }
  };

  // Commit both drafts and return the authoritative task text for the stale-guard.
  const flushDrafts = (): string => {
    const text = finishTitleEdit();
    commitNote();
    return text;
  };

  const applyReminder = (base: string, dueAt: number | null) => {
    const next = setTaskReminder(base, dueAt);
    if (!next || next === base) return;
    if (currentText.current === base) currentText.current = next;
    todos.edit(file, item.index, base, next);
  };

  const openTaskReminderModal = () => {
    if (drag?.shouldIgnorePress()) return;
    const base = expandedRef.current ? flushDrafts() : finishTitleEdit();
    const current = parseReminder(base);
    const bare = current ? stripReminder(base) : "";
    openReminderPicker?.({
      taskLabel: bare || base,
      dueAt: current?.dueAt ?? null,
      canRemove: bare !== "",
      // This render's `applyReminder` pins file, index, and base, so if a poll
      // shifts indices while the modal is open the server's stale-text guard
      // rejects the edit instead of changing another row.
      onSave: (dueAt) => applyReminder(base, dueAt),
    });
  };

  useLayoutEffect(() => {
    if (!registerZone || !draggable) return;
    return registerZone(zoneKey, () => {
      const view = rowRef.current;
      const { file: zoneFile, group: zoneGroup, item: zoneItem } = zoneData.current;
      return view
        ? { kind: "row", group: zoneGroup, file: zoneFile, item: zoneItem, view }
        : null;
    });
  }, [registerZone, zoneKey, draggable]);

  // Props that differ from what this row last saw come from a poll, or from
  // this row's own optimistic commit echoing back. While a draft is dirty we
  // keep it and keep the stale guard text: rows are keyed by index, so a row
  // whose props changed may now be a different task, and the server must
  // refuse the commit rather than rename the wrong one.
  if (item.text !== prevPropText.current || item.note !== prevPropNote.current) {
    const dirty =
      (editingTitle && normalizeTaskText(draft) !== taskDisplayTitle(currentText.current)) ||
      normalizeNoteText(draftNote) !== currentNote.current;
    if (!dirty) {
      prevPropText.current = item.text;
      prevPropNote.current = item.note;
      currentText.current = item.text;
      currentNote.current = item.note;
      if (editingTitle) setDraftSync(taskDisplayTitle(item.text));
      setDraftNote(item.note);
    }
  }

  // Never let an unmount blur (e.g. a removed row or filter switch) fire a stale edit.
  useLayoutEffect(
    () => () => {
      committed.current = true;
      noteCommitted.current = true;
      if (collapseTimer.current) clearTimeout(collapseTimer.current);
    },
    [],
  );

  useEffect(() => {
    if (lifted && expandedRef.current) collapsePanel();
  }, [lifted]);

  useEffect(() => {
    const animation = Animated.timing(expandAnim, {
      toValue: expanded ? panelHeight : 0,
      duration: 180,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: false,
    });
    animation.start();
    return () => animation.stop();
  }, [expanded, panelHeight, expandAnim]);

  // Title taps edit only the clean title text; an existing reminder token is
  // preserved automatically unless the user types a new `!YYYY-MM-DD` token.
  const beginTitleEdit = () => {
    if (drag?.shouldIgnorePress()) return;
    committed.current = false;
    editingTitleRef.current = true;
    setDraftSync(taskDisplayTitle(currentText.current));
    setEditingTitle(true);
  };

  const cancelCollapse = () => {
    if (collapseTimer.current) {
      clearTimeout(collapseTimer.current);
      collapseTimer.current = null;
    }
  };

  // Idempotent close: commits both drafts and drops input focus so the
  // keyboard goes away with the panel.
  const collapsePanel = () => {
    if (!expandedRef.current) return;
    cancelCollapse();
    panelPressing.current = false;
    flushDrafts();
    noteFocusedRef.current = false;
    noteInputRef.current?.blur();
    setExpanded(false);
  };

  // The delay lets a press on a panel action (delete, unlink, …) resolve
  // before the row re-renders; active presses inside the panel pause it so
  // noteInput.onBlur (which fires after pointerdown) cannot collapse mid-click.
  const scheduleCollapse = () => {
    cancelCollapse();
    if (panelPressing.current) return;
    collapseTimer.current = setTimeout(() => {
      collapseTimer.current = null;
      if (!titleFocused.current && !noteFocusedRef.current && !panelPressing.current) {
        collapsePanel();
      }
    }, COLLAPSE_DELAY_MS);
  };

  const beginPanelPress = () => {
    panelPressing.current = true;
    cancelCollapse();
  };

  const endPanelPress = () => {
    if (!panelPressing.current) return;
    panelPressing.current = false;
    if (!titleFocused.current && !noteFocusedRef.current) scheduleCollapse();
  };

  const toggleExpanded = () => {
    if (drag?.shouldIgnorePress()) return;
    if (expanded) {
      collapsePanel();
    } else {
      cancelCollapse();
      finishTitleEdit();
      noteCommitted.current = false;
      setDraftNote(currentNote.current);
      setExpanded(true);
      // Focus the note so the panel owns focus; clicking anywhere outside
      // blurs it, which collapses the panel (scheduleCollapse).
      noteInputRef.current?.focus();
    }
  };

  const armRowDrag = (event: DragPointEvent) => {
    if (!drag || !draggable || editingTitle) return;
    const point = eventPoint(event);
    if (point) drag.armDrag(zoneKey, point.x, point.y);
  };

  return (
    <View
      ref={rowRef}
      collapsable={false}
      style={[
        !last && styles.divider,
        { borderBottomColor: theme.colors.border },
        lifted && styles.dragLifted,
      ]}
    >
      <View
        style={styles.row}
        // Arming hangs off several input paths because hosts differ: pointer
        // events cover mouse and Fabric touch, touch events cover legacy
        // touch, and the responder-capture hook covers hosts that dispatch
        // neither. None of them claim the gesture, so taps still reach the
        // controls inside.
        onStartShouldSetResponderCapture={(event) => {
          armRowDrag(event);
          return false;
        }}
        onPointerDown={armRowDrag}
        onTouchStart={armRowDrag}
      >
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: item.done }}
          accessibilityLabel={`${item.done ? "Uncheck" : "Check off"} ${item.text}`}
          hitSlop={8}
          onPress={() => {
            if (drag?.shouldIgnorePress()) return;
            const text = flushDrafts();
            todos.toggle(file, item.index, text);
          }}
          style={styles.checkboxHit}
        >
          <View
            style={[
              styles.checkbox,
              {
                borderColor: item.done ? theme.colors.accent : theme.colors.border,
                backgroundColor: item.done ? theme.colors.accent : theme.colors.surface0,
              },
            ]}
          >
            {item.done ? (
              <Icon name="Check" size={11} color={theme.colors.accentForeground} />
            ) : null}
          </View>
        </Pressable>
        <View style={styles.rowMain}>
          {editingTitle ? (
            <TextInput
              ref={titleInputRef}
              value={draft}
              onChangeText={setDraftSync}
              autoFocus
              multiline
              submitBehavior="blurAndSubmit"
              onFocus={() => {
                committed.current = false;
                titleFocused.current = true;
                cancelCollapse();
              }}
              onSubmitEditing={finishTitleEdit}
              onBlur={() => {
                finishTitleEdit();
                scheduleCollapse();
              }}
              onKeyPress={({ nativeEvent }) => {
                if (nativeEvent.key === "Escape") {
                  // Cancel: the blur must not commit the dirty draft.
                  committed.current = true;
                  finishTitleEdit();
                  scheduleCollapse();
                }
              }}
              returnKeyType="done"
              accessibilityLabel={`Edit ${item.text}`}
              style={[styles.titleText, styles.editInput, { color: theme.colors.foreground }]}
            />
          ) : (
            <View style={styles.rowTitle}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Edit ${item.text}`}
                onPress={beginTitleEdit}
                style={styles.rowTitlePress}
              >
                <Text
                  selectable={false}
                  style={[
                    styles.titleText,
                    {
                      color: item.done ? theme.colors.foregroundMuted : theme.colors.foreground,
                      textDecorationLine: item.done ? "line-through" : "none",
                    },
                  ]}
                >
                  {displayText}
                </Text>
              </Pressable>
              {reminder || showSource ? (
                <View style={styles.itemMetaRow}>
                  {reminder ? (
                    <ReminderChip
                      label={reminderLabel}
                      color={reminderColor}
                      onPress={openTaskReminderModal}
                    />
                  ) : null}
                  {showSource ? (
                    <View style={styles.itemSourceBadge}>
                      <Icon
                        name={file.projectId === null ? "Inbox" : "FolderGit2"}
                        size={10}
                        color={theme.colors.foregroundMuted}
                      />
                      <Text
                        selectable={false}
                        numberOfLines={1}
                        style={[styles.itemSourceText, { color: theme.colors.foregroundMuted }]}
                      >
                        {file.label}
                      </Text>
                    </View>
                  ) : null}
                </View>
              ) : null}
              {item.note ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Show details of ${item.text}`}
                  onPress={() => {
                    if (drag?.shouldIgnorePress()) return;
                    if (!expanded) toggleExpanded();
                  }}
                  style={styles.rowTitlePress}
                >
                  <Text
                    selectable={false}
                    style={[styles.itemNote, { color: theme.colors.foregroundMuted }]}
                  >
                    {item.note}
                  </Text>
                </Pressable>
              ) : null}
              {boundWorkspaceId && boundWorkspaceLabel ? (
                canOpenBoundWorkspace ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Open workspace ${boundWorkspaceLabel}`}
                    hitSlop={4}
                    onPress={() => {
                      if (!drag?.shouldIgnorePress()) onOpenWorkspace!(boundWorkspaceId);
                    }}
                    style={styles.itemWorkspaceLink}
                  >
                    <Icon name="Link2" size={11} color={theme.colors.accent} />
                    <Text
                      selectable={false}
                      numberOfLines={1}
                      style={[styles.itemWorkspaceText, { color: theme.colors.accent }]}
                    >
                      {boundWorkspaceLabel}
                    </Text>
                    <Icon name="ArrowUpRight" size={11} color={theme.colors.accent} />
                  </Pressable>
                ) : (
                  <View
                    accessibilityLabel={
                      boundWorkspaceArchived
                        ? `Workspace ${boundWorkspaceLabel} archived`
                        : `Workspace ${boundWorkspaceLabel}`
                    }
                    style={styles.itemWorkspaceLink}
                  >
                    <Icon
                      name={boundWorkspaceArchived ? "Archive" : "Link2"}
                      size={11}
                      color={theme.colors.foregroundMuted}
                    />
                    <Text
                      selectable={false}
                      numberOfLines={1}
                      style={[
                        styles.itemWorkspaceText,
                        { color: theme.colors.foregroundMuted },
                      ]}
                    >
                      {boundWorkspaceLabel}
                    </Text>
                  </View>
                )
              ) : null}
            </View>
          )}
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            accessibilityLabel={expanded ? `Close details of ${item.text}` : `Edit ${item.text}`}
            hitSlop={8}
            onPress={toggleExpanded}
            style={styles.chevronButton}
          >
            <Icon
              name={expanded ? "ChevronUp" : "Pencil"}
              size={13}
              color={theme.colors.foregroundMuted}
            />
          </Pressable>
        </View>
      </View>
      <Animated.View
        style={[
          styles.rowExpand,
          {
            height: expandAnim,
            opacity: expandAnim.interpolate({
              inputRange: [0, Math.max(panelHeight, 1)],
              outputRange: [0, 1],
              extrapolate: "clamp",
            }),
          },
        ]}
      >
        <View
          style={styles.rowPanel}
          onPointerDown={beginPanelPress}
          onPointerUp={endPanelPress}
          onPointerCancel={endPanelPress}
          onPointerLeave={endPanelPress}
          onTouchStart={beginPanelPress}
          onTouchEnd={endPanelPress}
          onTouchCancel={endPanelPress}
          onLayout={(event) => {
            const height = event.nativeEvent.layout.height;
            if (height !== panelHeight) setPanelHeight(height);
          }}
        >
          <TextInput
            ref={noteInputRef}
            value={draftNote}
            onChangeText={(text) => {
              noteCommitted.current = false;
              setDraftNote(text);
            }}
            multiline
            onFocus={() => {
              noteCommitted.current = false;
              setNoteFocused(true);
              noteFocusedRef.current = true;
              cancelCollapse();
            }}
            onBlur={() => {
              setNoteFocused(false);
              noteFocusedRef.current = false;
              commitNote();
              scheduleCollapse();
            }}
            onKeyPress={({ nativeEvent }) => {
              if (nativeEvent.key === "Escape") {
                noteCommitted.current = true;
                setDraftNote(currentNote.current);
                noteInputRef.current?.blur();
              }
            }}
            placeholder="Add a note…"
            placeholderTextColor={theme.colors.foregroundMuted}
            accessibilityLabel={`Note for ${item.text}`}
            style={[
              styles.noteInput,
              {
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface0,
                borderColor: noteFocused ? theme.colors.accent : theme.colors.border,
              },
            ]}
          />
          <View style={[styles.spacedRow, styles.noteActions]}>
            <View style={styles.noteActionsLeft}>
              {reminder ? (
                <View
                  style={[
                    styles.noteLinkGroup,
                    styles.noteReminderGroup,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Change reminder ${reminderLabel}`}
                    hitSlop={{ top: 4, bottom: 4, left: 4, right: 0 }}
                    onPress={openTaskReminderModal}
                    style={({ pressed }) => [
                      styles.noteActionButton,
                      canRemoveReminder && styles.noteLinkOpen,
                      pressed && { backgroundColor: theme.colors.surface2 },
                    ]}
                  >
                    <Icon name="Bell" size={12} color={reminderColor} />
                    <Text
                      numberOfLines={1}
                      style={[styles.rowActionText, styles.noteLinkLabel, { color: reminderColor }]}
                    >
                      {reminderLabel}
                    </Text>
                  </Pressable>
                  {canRemoveReminder ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Remove reminder"
                      hitSlop={{ top: 4, bottom: 4, left: 2, right: 6 }}
                      onPress={() => {
                        applyReminder(flushDrafts(), null);
                      }}
                      style={({ pressed }) => [
                        styles.noteUnlinkButton,
                        pressed && { backgroundColor: theme.colors.surface2 },
                      ]}
                    >
                      <Icon name="X" size={11} color={theme.colors.foregroundMuted} />
                    </Pressable>
                  ) : null}
                </View>
              ) : (
                <NoteActionButton
                  theme={theme}
                  icon="Bell"
                  label="Remind"
                  color={theme.colors.foregroundMuted}
                  accessibilityLabel={`Set reminder for ${displayText}`}
                  onPress={openTaskReminderModal}
                />
              )}
              {boundWorkspaceId && boundWorkspaceLabel ? (
                canOpenBoundWorkspace ? (
                  <View style={styles.noteLinkGroup}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Open workspace ${boundWorkspaceLabel}`}
                      hitSlop={4}
                      onPress={() => {
                        flushDrafts();
                        onOpenWorkspace!(boundWorkspaceId);
                      }}
                      style={({ pressed }) => [
                        styles.noteActionButton,
                        styles.noteLinkOpen,
                        pressed && { backgroundColor: theme.colors.surface2 },
                      ]}
                    >
                      <Icon name="Link2" size={12} color={theme.colors.accent} />
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.rowActionText,
                          styles.noteLinkLabel,
                          { color: theme.colors.accent },
                        ]}
                      >
                        {boundWorkspaceLabel}
                      </Text>
                      <Icon name="ArrowUpRight" size={11} color={theme.colors.accent} />
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Unlink workspace ${boundWorkspaceLabel}`}
                      hitSlop={4}
                      onPress={() => {
                        todos.link(file, item.index, flushDrafts(), null);
                      }}
                      style={({ pressed }) => [
                        styles.noteUnlinkButton,
                        pressed && { backgroundColor: theme.colors.surface2 },
                      ]}
                    >
                      <Icon name="X" size={11} color={theme.colors.foregroundMuted} />
                    </Pressable>
                  </View>
                ) : (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Unlink workspace ${boundWorkspaceLabel}`}
                    hitSlop={4}
                    onPress={() => {
                      todos.link(file, item.index, flushDrafts(), null);
                    }}
                    style={({ pressed }) => [
                      styles.noteActionButton,
                      styles.noteLinkGroup,
                      pressed && { backgroundColor: theme.colors.surface2 },
                    ]}
                  >
                    <Icon
                      name={boundWorkspaceArchived ? "Archive" : "Link2"}
                      size={12}
                      color={
                        boundWorkspaceArchived ? theme.colors.foregroundMuted : theme.colors.accent
                      }
                    />
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.rowActionText,
                        styles.noteLinkLabel,
                        {
                          color: boundWorkspaceArchived
                            ? theme.colors.foregroundMuted
                            : theme.colors.accent,
                        },
                      ]}
                    >
                      {boundWorkspaceLabel}
                    </Text>
                    <Icon name="X" size={11} color={theme.colors.foregroundMuted} />
                  </Pressable>
                )
              ) : currentWorkspace ? (
                <NoteActionButton
                  theme={theme}
                  icon="Link2"
                  label="Link workspace"
                  color={theme.colors.foregroundMuted}
                  accessibilityLabel={`Link workspace ${currentWorkspace.label}`}
                  onPress={() => {
                    todos.link(file, item.index, flushDrafts(), currentWorkspace);
                  }}
                />
              ) : null}
            </View>
            <NoteActionButton
              theme={theme}
              icon="Trash2"
              label="Delete"
              color={theme.colors.statusDanger}
              accessibilityLabel={`Delete ${item.text}`}
              onPress={() => {
                committed.current = true;
                noteCommitted.current = true;
                todos.remove(file, item.index, currentText.current);
                // Rows are keyed by index, so the next task takes over this
                // row: close the panel instead of leaving it open on that task.
                collapsePanel();
              }}
            />
          </View>
        </View>
      </Animated.View>
    </View>
  );
}

/** Rows for one file; `last` marks whether the final row ends the card (no divider). */
function TodoRows({
  items,
  file,
  group,
  theme,
  todos,
  last,
  currentWorkspace,
  onOpenWorkspace,
}: {
  items: TodoItem[];
  file: TodoFile;
  group: DragGroup;
  theme: TodoTheme;
  todos: TodoActions;
  last: boolean;
  currentWorkspace?: WorkspaceBinding;
  onOpenWorkspace?: (workspaceId: string) => void;
}) {
  return items.map((item, idx) => (
    <TodoRow
      key={item.index}
      item={item}
      last={last && idx === items.length - 1}
      theme={theme}
      file={file}
      group={group}
      todos={todos}
      currentWorkspace={currentWorkspace}
      onOpenWorkspace={onOpenWorkspace}
    />
  ));
}

function TodoSection({
  file,
  theme,
  todos,
  compactHeader = false,
  currentWorkspace,
  onOpenWorkspace,
}: {
  file: TodoFile;
  theme: TodoTheme;
  todos: TodoActions;
  compactHeader?: boolean;
  currentWorkspace?: WorkspaceBinding;
  onOpenWorkspace?: (workspaceId: string) => void;
}) {
  const [showDone, setShowDone] = useState(false);
  const openItems = file.items.filter((item) => !item.done);
  const doneItems = file.items.filter((item) => item.done);
  const total = file.items.length;
  const isInbox = file.projectId === null;
  const drag = useContext(TodoDragContext);
  const registerZone = drag?.register;
  // The whole section (header + card) is the "append at end" zone for both
  // groups; row zones take priority for precise positions. This also lets a
  // done item drop into a file that has no completed items yet.
  const sectionRef = useRef<View>(null);
  const zoneFile = useLatest(file);
  const baseKey = `${file.projectId ?? "inbox"}|${file.path}`;

  useLayoutEffect(() => {
    if (!registerZone) return;
    const endZone = (group: DragGroup) => () =>
      sectionRef.current
        ? { kind: "end" as const, group, file: zoneFile.current, item: null, view: sectionRef.current }
        : null;
    const offOpen = registerZone(`${baseKey}|end|open`, endZone("open"));
    const offDone = registerZone(`${baseKey}|end|done`, endZone("done"));
    return () => {
      offOpen();
      offDone();
    };
  }, [registerZone, baseKey]);

  return (
    <View ref={sectionRef} collapsable={false} style={styles.section}>
      {compactHeader ? (
        <View style={styles.compactHeader}>
          <View style={styles.spacedRow}>
            <Text style={[styles.compactStatus, { color: theme.colors.foreground }]}>
              {openItems.length === 0 && total > 0 ? "All done" : `${openItems.length} remaining`}
            </Text>
            {doneItems.length > 0 ? (
              <Text style={[styles.compactDoneCount, { color: theme.colors.foregroundMuted }]}>
                {doneItems.length}/{total} completed
              </Text>
            ) : null}
          </View>
          <ProgressBar theme={theme} done={doneItems.length} total={total} />
        </View>
      ) : (
        <View style={styles.sectionHeader}>
          <View
            style={[
              styles.sectionIcon,
              { backgroundColor: isInbox ? theme.colors.accent : theme.colors.surface2 },
            ]}
          >
            <Icon
              name={isInbox ? "Inbox" : "FolderGit2"}
              size={14}
              color={isInbox ? theme.colors.accentForeground : theme.colors.foreground}
            />
          </View>
          <View style={styles.sectionTitleBlock}>
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]} numberOfLines={1}>
              {file.label}
            </Text>
            <Text
              style={[styles.sectionPath, { color: theme.colors.foregroundMuted }]}
              numberOfLines={1}
              ellipsizeMode="middle"
            >
              {isInbox ? "~/TODO.md" : file.path}
            </Text>
          </View>
          {openItems.length > 0 ? (
            <CountBadge theme={theme} count={openItems.length} foreground />
          ) : (
            <Icon name="CheckCircle2" size={15} color={theme.colors.statusSuccess} />
          )}
          {file.workspaceId && onOpenWorkspace ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Open ${file.label}`}
              hitSlop={6}
              onPress={() => onOpenWorkspace(file.workspaceId!)}
              style={[styles.openWorkspaceButton, { borderColor: theme.colors.border }]}
            >
              <Icon name="ArrowUpRight" size={13} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}
        </View>
      )}

      {file.error ? (
        <EmptyCard theme={theme} text={file.error} danger />
      ) : total === 0 ? (
        <EmptyCard theme={theme} text="No tasks yet — add one above." />
      ) : (
        <Card theme={theme}>
          <TodoRows
            items={openItems}
            file={file}
            group="open"
            theme={theme}
            todos={todos}
            last={doneItems.length === 0}
            currentWorkspace={currentWorkspace}
            onOpenWorkspace={onOpenWorkspace}
          />
          {doneItems.length > 0 ? (
            <View>
              <View
                style={[
                  styles.spacedRow,
                  styles.completedBar,
                  showDone && styles.divider,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderBottomColor: theme.colors.border,
                  },
                ]}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={showDone ? "Hide completed tasks" : "Show completed tasks"}
                  onPress={() => setShowDone((prev) => !prev)}
                  style={styles.completedToggle}
                >
                  <Icon
                    name={showDone ? "ChevronDown" : "ChevronRight"}
                    size={13}
                    color={theme.colors.foregroundMuted}
                  />
                  <Text style={[styles.completedText, { color: theme.colors.foregroundMuted }]}>
                    Completed · {doneItems.length}
                  </Text>
                </Pressable>
              </View>
              {showDone ? (
                <TodoRows
                  items={doneItems}
                  file={file}
                  group="done"
                  theme={theme}
                  todos={todos}
                  last
                  currentWorkspace={currentWorkspace}
                  onOpenWorkspace={onOpenWorkspace}
                />
              ) : null}
            </View>
          ) : null}
        </Card>
      )}
    </View>
  );
}

type ReminderPickerRequest = {
  taskLabel?: string;
  dueAt: number | null;
  canRemove?: boolean;
  onSave: (dueAt: number | null) => void;
};

const ReminderPickerContext = createContext<((request: ReminderPickerRequest) => void) | null>(null);

type UiTone = "accent" | "danger" | "warning" | "muted";

function toneColor(theme: TodoTheme, tone: UiTone): string {
  switch (tone) {
    case "accent":
      return theme.colors.accent;
    case "danger":
      return theme.colors.statusDanger;
    case "warning":
      return theme.colors.statusWarning;
    default:
      return theme.colors.foregroundMuted;
  }
}

function reminderChipColor(theme: TodoTheme, dueAt: number, done: boolean, now: number): string {
  if (done) return theme.colors.foregroundMuted;
  const urgency = reminderUrgency(dueAt, now);
  return toneColor(theme, urgency === "overdue" ? "danger" : urgency === "soon" ? "warning" : "muted");
}

/** Clickable reminder chip shown under a task title; tapping opens the scheduler directly. */
function ReminderChip({
  label,
  color,
  onPress,
}: {
  label: string;
  color: string;
  onPress?: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Reminder ${label}. Tap to edit`}
      hitSlop={4}
      onPress={onPress}
      style={({ pressed }) => [styles.itemReminder, pressed && { opacity: 0.7 }]}
    >
      <Icon name="Bell" size={11} color={color} />
      <Text selectable={false} style={[styles.itemReminderText, { color }]}>
        {label}
      </Text>
    </Pressable>
  );
}

const CALENDAR_WEEKDAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"] as const;
const CALENDAR_NAV_BUTTONS = [
  { delta: -1, label: "Previous month", icon: "ChevronLeft" },
  { delta: 1, label: "Next month", icon: "ChevronRight" },
] as const;
const REMINDER_QUICK_HOURS = [9, 12, 15, 18, 21] as const;
const SCHEDULED_GROUPS = [
  { key: "overdue", title: "Overdue", icon: "AlertCircle", tone: "danger" },
  { key: "today", title: "Today", icon: "Sun", tone: "warning" },
  { key: "upcoming", title: "Upcoming", icon: "CalendarDays", tone: "muted" },
] as const;

function calendarDayKey(year: number, month: number, day: number): number {
  return year * 10_000 + month * 100 + day;
}

function seedReminderPicker(dueAt: number | null, now: number) {
  const base = new Date(dueAt ?? now);
  const year = base.getFullYear();
  const month = base.getMonth() + 1;
  const day = base.getDate();
  const time =
    dueAt !== null
      ? { hour: base.getHours(), minute: base.getMinutes() }
      : defaultReminderTimeForDate(year, month, day, now);
  return { year, month, day, ...time, customized: dueAt !== null };
}

function ReminderPickerContent({
  theme,
  request,
  onClose,
}: {
  theme: TodoTheme;
  request: ReminderPickerRequest;
  onClose: () => void;
}) {
  const [seed] = useState(() => {
    const openedAt = Date.now();
    return { openedAt, ...seedReminderPicker(request.dueAt, openedAt) };
  });
  const clockNow = useNow();
  const now = Math.max(clockNow, seed.openedAt);

  const [selectedDate, setSelectedDate] = useState({
    year: seed.year,
    month: seed.month,
    day: seed.day,
  });
  const [viewMonth, setViewMonth] = useState({
    year: seed.year,
    month: seed.month,
  });
  const [time, setTime] = useState({ hour: seed.hour, minute: seed.minute });
  const [timeDraft, setTimeDraft] = useState(() => formatTimeHHMM(seed.hour, seed.minute));
  const timeDraftRef = useRef(timeDraft);
  // Never read during render (only the calendar-day onPress consults it), so a
  // ref avoids a re-render whenever the user first edits the time.
  const timeCustomized = useRef(seed.customized);
  const [timeInvalid, setTimeInvalid] = useState(false);

  const setTimeDraftSync = (value: string) => {
    timeDraftRef.current = value;
    setTimeDraft(value);
  };

  const applyTime = (nextHour: number, nextMinute: number, customized = true) => {
    setTime({ hour: nextHour, minute: nextMinute });
    setTimeDraftSync(formatTimeHHMM(nextHour, nextMinute));
    if (customized) timeCustomized.current = true;
    setTimeInvalid(false);
  };

  const commitTimeDraft = (): { hour: number; minute: number } | null => {
    const parsed = parseTimeInput(timeDraftRef.current);
    if (!parsed) {
      setTimeInvalid(true);
      return null;
    }
    // Every valid draft already updated `time` as it was typed or applied, so
    // only the draft's formatting is left to normalize.
    setTimeDraftSync(formatTimeHHMM(parsed.hour, parsed.minute));
    setTimeInvalid(false);
    return parsed;
  };

  const saveAndClose = (dueAt: number | null) => {
    if (dueAt === null || request.dueAt !== normalizeReminderDueAt(dueAt)) {
      request.onSave(dueAt);
    }
    onClose();
  };

  const handleSave = () => {
    const parsed = commitTimeDraft();
    if (!parsed) return;
    saveAndClose(
      localDueAt(selectedDate.year, selectedDate.month, selectedDate.day, parsed.hour, parsed.minute),
    );
  };

  const presets = useMemo(() => reminderQuickPresets(now), [now]);
  const weeks = useMemo(() => {
    const cells = buildCalendarMonth(viewMonth.year, viewMonth.month);
    return Array.from({ length: cells.length / 7 }, (_, i) => cells.slice(i * 7, (i + 1) * 7));
  }, [viewMonth.year, viewMonth.month]);

  const todayDate = new Date(now);
  const today = {
    year: todayDate.getFullYear(),
    month: todayDate.getMonth() + 1,
    day: todayDate.getDate(),
  };
  const todayKey = calendarDayKey(today.year, today.month, today.day);
  const selectedKey = calendarDayKey(selectedDate.year, selectedDate.month, selectedDate.day);
  const viewingCurrentMonth = viewMonth.year === today.year && viewMonth.month === today.month;

  const renderTimeStepButton = (direction: -1 | 1) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={direction < 0 ? "15 minutes earlier" : "15 minutes later"}
      hitSlop={4}
      onPress={() => {
        const next = stepReminderTime(time.hour, time.minute, direction);
        applyTime(next.hour, next.minute);
      }}
      style={({ pressed }) => [
        styles.timeStepButton,
        {
          backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <Icon
        name={direction < 0 ? "Minus" : "Plus"}
        size={12}
        color={theme.colors.foregroundMuted}
      />
    </Pressable>
  );

  return (
    <Modal.Content contentContainerStyle={styles.reminderModalContent}>
      {request.taskLabel ? (
        <Text
          numberOfLines={1}
          style={[styles.reminderModalTask, { color: theme.colors.foregroundMuted }]}
        >
          {request.taskLabel}
        </Text>
      ) : null}

      <Card theme={theme}>
        {presets.map((preset, idx) => {
          const selected = request.dueAt === preset.dueAt;
          return (
            <Pressable
              key={preset.id}
              accessibilityRole="button"
              accessibilityLabel={`${preset.label}, ${preset.hint}`}
              onPress={() => saveAndClose(preset.dueAt)}
              style={({ pressed }) => [
                styles.spacedRow,
                styles.reminderPresetRow,
                idx < presets.length - 1 && styles.divider,
                {
                  borderBottomColor: theme.colors.border,
                  backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                },
              ]}
            >
              <View style={styles.reminderPresetLeft}>
                <Icon name={preset.icon} size={15} color={toneColor(theme, preset.tone)} />
                <Text style={[styles.reminderPresetLabel, { color: theme.colors.foreground }]}>
                  {preset.label}
                </Text>
              </View>
              <View style={styles.reminderInlineRow}>
                <Text style={[styles.reminderPresetHint, { color: theme.colors.foregroundMuted }]}>
                  {preset.hint}
                </Text>
                {selected ? <Icon name="Check" size={13} color={theme.colors.accent} /> : null}
              </View>
            </Pressable>
          );
        })}
      </Card>

      <Card theme={theme}>
        <View style={styles.calendarSection}>
          <View style={[styles.spacedRow, styles.calendarHeader]}>
            <Text style={[styles.calendarMonthTitle, { color: theme.colors.foreground }]}>
              {formatCalendarMonthTitle(viewMonth.year, viewMonth.month)}
            </Text>
            <View style={styles.calendarNav}>
              {!viewingCurrentMonth ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Jump to current month"
                  hitSlop={4}
                  onPress={() => setViewMonth({ year: today.year, month: today.month })}
                  style={({ pressed }) => [
                    styles.calendarTodayButton,
                    {
                      backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={[styles.reminderPillText, { color: theme.colors.foregroundMuted }]}
                  >
                    Today
                  </Text>
                </Pressable>
              ) : null}
              {CALENDAR_NAV_BUTTONS.map(({ delta, label, icon }) => (
                <Pressable
                  key={icon}
                  accessibilityRole="button"
                  accessibilityLabel={label}
                  hitSlop={4}
                  onPress={() =>
                    setViewMonth((prev) => shiftCalendarMonth(prev.year, prev.month, delta))
                  }
                  style={({ pressed }) => [
                    styles.calendarNavButton,
                    { backgroundColor: pressed ? theme.colors.surface2 : "transparent" },
                  ]}
                >
                  <Icon name={icon} size={15} color={theme.colors.foregroundMuted} />
                </Pressable>
              ))}
            </View>
          </View>

          <View style={styles.calendarRow}>
            {CALENDAR_WEEKDAYS.map((weekday) => (
              <View key={weekday} style={styles.calendarCell}>
                <Text
                  selectable={false}
                  style={[styles.calendarWeekday, { color: theme.colors.foregroundMuted }]}
                >
                  {weekday}
                </Text>
              </View>
            ))}
          </View>

          {weeks.map((week, rowIdx) => (
            <View key={`${viewMonth.year}-${viewMonth.month}-${rowIdx}`} style={styles.calendarRow}>
              {week.map((cell) => {
                const cellKey = calendarDayKey(cell.year, cell.month, cell.day);
                const isSelected = cellKey === selectedKey;
                const isToday = cellKey === todayKey;
                const isPast = cellKey < todayKey;
                return (
                  <View key={cellKey} style={styles.calendarCell}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ selected: isSelected }}
                      accessibilityLabel={`${cell.year}-${cell.month}-${cell.day}`}
                      onPress={() => {
                        setSelectedDate({ year: cell.year, month: cell.month, day: cell.day });
                        if (!cell.inMonth) setViewMonth({ year: cell.year, month: cell.month });
                        if (!timeCustomized.current) {
                          const resolved = defaultReminderTimeForDate(
                            cell.year,
                            cell.month,
                            cell.day,
                            now,
                          );
                          applyTime(resolved.hour, resolved.minute, false);
                        }
                      }}
                      style={({ pressed }) => [
                        styles.calendarDayButton,
                        isSelected
                          ? { backgroundColor: theme.colors.accent }
                          : isToday
                            ? {
                                borderWidth: 1,
                                borderColor: theme.colors.accent,
                                backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                              }
                            : pressed
                              ? { backgroundColor: theme.colors.surface2 }
                              : null,
                      ]}
                    >
                      <Text
                        selectable={false}
                        style={[
                          styles.calendarDayText,
                          {
                            color: isSelected
                              ? theme.colors.accentForeground
                              : isToday
                                ? theme.colors.accent
                                : theme.colors.foreground,
                            fontWeight: isSelected || isToday ? "600" : "400",
                            opacity: isSelected ? 1 : !cell.inMonth ? 0.35 : isPast ? 0.45 : 1,
                          },
                        ]}
                      >
                        {cell.day}
                      </Text>
                    </Pressable>
                  </View>
                );
              })}
            </View>
          ))}
        </View>

        <View style={[styles.timeSection, { borderTopColor: theme.colors.border }]}>
          <View style={styles.spacedRow}>
            <View style={styles.reminderPresetLeft}>
              <Icon
                name="Clock"
                size={14}
                color={timeInvalid ? theme.colors.statusDanger : theme.colors.foregroundMuted}
              />
              <Text
                style={[
                  styles.reminderPresetLabel,
                  { color: timeInvalid ? theme.colors.statusDanger : theme.colors.foreground },
                ]}
              >
                {timeInvalid ? "Invalid time" : "Time"}
              </Text>
            </View>
            <View style={styles.reminderInlineRow}>
              {renderTimeStepButton(-1)}
              <TextInput
                value={timeDraft}
                onChangeText={(text) => {
                  setTimeDraftSync(text);
                  const parsed = parseTimeInput(text);
                  if (parsed) {
                    setTime(parsed);
                    timeCustomized.current = true;
                  }
                  setTimeInvalid(false);
                }}
                onBlur={commitTimeDraft}
                onSubmitEditing={handleSave}
                keyboardType="numbers-and-punctuation"
                returnKeyType="done"
                maxLength={7}
                selectTextOnFocus
                accessibilityLabel="Reminder time in HH:mm"
                style={[
                  styles.timeInput,
                  {
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface0,
                    borderColor: timeInvalid ? theme.colors.statusDanger : theme.colors.border,
                  },
                ]}
              />
              {renderTimeStepButton(1)}
            </View>
          </View>

          <View style={styles.reminderInlineRow}>
            {REMINDER_QUICK_HOURS.map((slotHour) => {
              const label = formatTimeHHMM(slotHour, 0);
              const active = time.hour === slotHour && time.minute === 0 && !timeInvalid;
              return (
                <Pressable
                  key={slotHour}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={`Set time to ${label}`}
                  onPress={() => applyTime(slotHour, 0)}
                  style={({ pressed }) => [
                    styles.quickTimePill,
                    {
                      backgroundColor: active || pressed ? theme.colors.surface2 : theme.colors.surface0,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    selectable={false}
                    style={[
                      styles.reminderPillText,
                      { color: active ? theme.colors.accent : theme.colors.foregroundMuted },
                    ]}
                  >
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      </Card>

      <View style={[styles.spacedRow, styles.reminderModalFooter]}>
        {request.dueAt !== null && request.canRemove !== false ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Remove reminder"
            onPress={() => saveAndClose(null)}
            style={({ pressed }) => [
              styles.reminderRemoveButton,
              pressed && { backgroundColor: theme.colors.surface2 },
            ]}
          >
            <Icon name="Trash2" size={13} color={theme.colors.statusDanger} />
            <Text style={[styles.reminderRemoveText, { color: theme.colors.statusDanger }]}>
              Remove
            </Text>
          </Pressable>
        ) : (
          <View style={styles.reminderPreview}>
            <Icon name="Bell" size={12} color={theme.colors.foregroundMuted} />
            <Text
              numberOfLines={1}
              style={[styles.reminderPreviewText, { color: theme.colors.foregroundMuted }]}
            >
              {formatReminderLabel(
                localDueAt(
                  selectedDate.year,
                  selectedDate.month,
                  selectedDate.day,
                  time.hour,
                  time.minute,
                ),
                now,
              )}
            </Text>
          </View>
        )}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Save reminder"
          onPress={handleSave}
          style={({ pressed }) => [
            styles.reminderSaveButton,
            {
              backgroundColor: theme.colors.accent,
              opacity: pressed ? 0.85 : 1,
            },
          ]}
        >
          <Text style={[styles.reminderSaveText, { color: theme.colors.accentForeground }]}>
            Save
          </Text>
        </Pressable>
      </View>
    </Modal.Content>
  );
}

function ReminderPickerProvider({
  theme,
  children,
}: {
  theme: TodoTheme;
  children: ReactNode;
}) {
  const [session, setSession] = useState<{ id: number; request: ReminderPickerRequest } | null>(
    null,
  );
  const nextId = useRef(0);
  const open = useCallback(
    (request: ReminderPickerRequest) => setSession({ id: ++nextId.current, request }),
    [],
  );
  const close = useCallback(() => setSession(null), []);
  return (
    <ReminderPickerContext.Provider value={open}>
      {children}
      <Modal
        title="Reminder"
        icon={<Icon name="Bell" size={16} color={theme.colors.accent} />}
        open={session !== null}
        onOpenChange={(isOpen) => {
          if (!isOpen) close();
        }}
      >
        {session ? (
          <ReminderPickerContent
            key={session.id}
            theme={theme}
            request={session.request}
            onClose={close}
          />
        ) : null}
      </Modal>
    </ReminderPickerContext.Provider>
  );
}

type ScheduledViewProps = {
  entries: readonly ScheduledTodoEntry[];
  theme: TodoTheme;
  todos: TodoActions;
  onOpenWorkspace?: (workspaceId: string) => void;
};

/** One chronological group (Overdue / Today / Upcoming) inside the Reminders view. */
function ScheduledGroupSection({
  group: { title, icon, tone },
  entries,
  theme,
  todos,
  onOpenWorkspace,
}: ScheduledViewProps & { group: (typeof SCHEDULED_GROUPS)[number] }) {
  if (entries.length === 0) return null;
  const iconColor = toneColor(theme, tone);
  return (
    <View style={styles.section}>
      <View style={styles.scheduledGroupHeader}>
        <Icon name={icon} size={14} color={iconColor} />
        <Text
          style={[
            styles.scheduledGroupTitle,
            { color: tone === "danger" ? theme.colors.statusDanger : theme.colors.foreground },
          ]}
        >
          {title}
        </Text>
        <CountBadge theme={theme} count={entries.length} danger={tone === "danger"} />
      </View>
      <Card theme={theme}>
        {entries.map((entry, idx) => (
          <TodoRow
            key={`${entry.file.path}|${entry.item.index}`}
            item={entry.item}
            last={idx === entries.length - 1}
            theme={theme}
            file={entry.file}
            group="open"
            todos={todos}
            showSource
            draggable={false}
            onOpenWorkspace={onOpenWorkspace}
          />
        ))}
      </Card>
    </View>
  );
}

/** The Reminders view. Owns the clock subscription so a tick re-buckets only this subtree. */
function ScheduledView({ entries, ...rest }: ScheduledViewProps) {
  const now = useNow();
  const scheduled = useMemo(() => bucketScheduledTodos(entries, now), [entries, now]);
  return SCHEDULED_GROUPS.map((group) => (
    <ScheduledGroupSection key={group.key} group={group} entries={scheduled[group.key]} {...rest} />
  ));
}

function EmptyCard({
  theme,
  text,
  danger = false,
}: {
  theme: TodoTheme;
  text: string;
  danger?: boolean;
}) {
  return (
    <Card theme={theme} style={styles.emptyCard}>
      <Text
        style={[
          styles.emptyText,
          { color: danger ? theme.colors.statusDanger : theme.colors.foregroundMuted },
        ]}
      >
        {text}
      </Text>
    </Card>
  );
}

/** Horizontal project target selector; owns its scroll lifecycle and arrows. */
function TargetPicker({
  theme,
  target,
  targets,
  onSelectTarget,
}: {
  theme: TodoTheme;
  target: TodoTarget;
  targets: TodoTarget[];
  onSelectTarget: (projectId: string | null) => void;
}) {
  const scrollRef = useRef<NativeScrollView>(null);
  useHorizontalMouseScroll(scrollRef);

  const rowWidthRef = useRef(0);
  const viewportWidthRef = useRef(0);
  const contentWidthRef = useRef(0);
  const scrollXRef = useRef(0);
  const pendingScrollRef = useRef<{ x: number; until: number } | null>(null);
  const [edges, setEdges] = useState({
    overflows: false,
    canScrollLeft: false,
    canScrollRight: false,
  });

  const syncEdges = useCallback(() => {
    const rowW = rowWidthRef.current;
    const viewW = viewportWidthRef.current;
    const contentW = contentWidthRef.current;
    // Check overflow against the outer row width so showing the scroll arrows
    // cannot shrink the viewport and oscillate back and forth.
    const overflows = rowW > 0 && contentW > rowW + 1;
    const maxScroll = viewW > 0 ? Math.max(contentW - viewW, 0) : null;
    if (!overflows) {
      scrollXRef.current = 0;
      pendingScrollRef.current = null;
    } else if (maxScroll !== null) {
      if (scrollXRef.current > maxScroll) scrollXRef.current = maxScroll;
      if (pendingScrollRef.current && pendingScrollRef.current.x > maxScroll) {
        pendingScrollRef.current = { ...pendingScrollRef.current, x: maxScroll };
      }
    }
    const x = scrollXRef.current;
    const canScrollLeft = overflows && x > 1;
    const canScrollRight = overflows && maxScroll !== null && x < maxScroll - 1;
    setEdges((prev) =>
      prev.overflows === overflows &&
      prev.canScrollLeft === canScrollLeft &&
      prev.canScrollRight === canScrollRight
        ? prev
        : { overflows, canScrollLeft, canScrollRight },
    );
  }, []);

  const scrollStep = (direction: -1 | 1) => {
    const viewW = viewportWidthRef.current;
    const maxScroll = Math.max(contentWidthRef.current - viewW, 0);
    if (maxScroll <= 0) return;
    const step = Math.max(Math.round(viewW * 0.7), 120);
    const now = Date.now();
    const pending = pendingScrollRef.current;
    const baseX = pending && now < pending.until ? pending.x : scrollXRef.current;
    const nextX = Math.min(Math.max(baseX + direction * step, 0), maxScroll);
    pendingScrollRef.current = { x: nextX, until: now + 450 };
    scrollRef.current?.scrollTo({ x: nextX, animated: true });
  };

  return (
    <View
      style={styles.targetPickerRow}
      onLayout={(event) => {
        rowWidthRef.current = event.nativeEvent.layout.width;
        syncEdges();
      }}
    >
      {edges.overflows ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Scroll projects left"
          disabled={!edges.canScrollLeft}
          hitSlop={4}
          onPress={() => scrollStep(-1)}
          style={({ pressed }) => [
            styles.targetScrollButton,
            {
              backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
              borderColor: theme.colors.border,
              opacity: edges.canScrollLeft ? 1 : 0.35,
            },
          ]}
        >
          <Icon name="ChevronLeft" size={13} color={theme.colors.foregroundMuted} />
        </Pressable>
      ) : null}

      <ScrollView
        ref={scrollRef}
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        style={styles.targetScroll}
        contentContainerStyle={styles.targetRow}
        scrollEventThrottle={16}
        onLayout={(event) => {
          viewportWidthRef.current = event.nativeEvent.layout.width;
          syncEdges();
        }}
        onContentSizeChange={(width) => {
          contentWidthRef.current = width;
          syncEdges();
        }}
        onScroll={(event) => {
          const x = event.nativeEvent.contentOffset.x;
          scrollXRef.current = x;
          if (pendingScrollRef.current && Math.abs(x - pendingScrollRef.current.x) <= 1) {
            pendingScrollRef.current = null;
          }
          viewportWidthRef.current = event.nativeEvent.layoutMeasurement.width;
          contentWidthRef.current = event.nativeEvent.contentSize.width;
          syncEdges();
        }}
      >
        {targets.map((item) => {
          const selected = item.projectId === target.projectId;
          const foreground = selected ? theme.colors.accentForeground : theme.colors.foreground;
          return (
            <Pressable
              key={item.projectId ?? "inbox"}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              accessibilityLabel={`Target ${item.label}`}
              onPress={() => onSelectTarget(item.projectId)}
              style={[
                styles.targetChip,
                {
                  backgroundColor: selected ? theme.colors.accent : theme.colors.surface1,
                  borderColor: selected ? theme.colors.accent : theme.colors.border,
                },
              ]}
            >
              <Icon
                name={item.projectId === null ? "Inbox" : "FolderGit2"}
                size={12}
                color={selected ? foreground : theme.colors.foregroundMuted}
              />
              <Text
                selectable={false}
                style={[styles.targetChipText, { color: foreground }]}
                numberOfLines={1}
              >
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>

      {edges.overflows ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Scroll projects right"
          disabled={!edges.canScrollRight}
          hitSlop={4}
          onPress={() => scrollStep(1)}
          style={({ pressed }) => [
            styles.targetScrollButton,
            {
              backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
              borderColor: theme.colors.border,
              opacity: edges.canScrollRight ? 1 : 0.35,
            },
          ]}
        >
          <Icon name="ChevronRight" size={13} color={theme.colors.foregroundMuted} />
        </Pressable>
      ) : null}
    </View>
  );
}

/** The single add field. Shows the target picker only when `targets` is given. */
function TodoComposer({
  theme,
  compact,
  gutter,
  target,
  targets,
  onSelectTarget,
  onAdd,
  error,
}: {
  theme: TodoTheme;
  compact: boolean;
  /** Horizontal inset matching the list content below, so the box edges align. */
  gutter: number;
  target: TodoTarget;
  targets?: TodoTarget[];
  onSelectTarget?: (projectId: string | null) => void;
  onAdd: (projectId: string | null, text: string) => Promise<unknown>;
  error: string | null;
}) {
  const [draft, setDraft] = useState("");
  const draftRef = useRef("");
  const [pendingReminder, setPendingReminder] = useState<number | null>(null);
  const [focused, setFocused] = useState(false);
  const inlineReminder = useMemo(() => parseReminder(draft), [draft]);
  const activeReminder = inlineReminder?.dueAt ?? pendingReminder;
  const now = useNow(pendingReminder !== null);
  const openReminderPicker = useContext(ReminderPickerContext);
  const hasDraft = normalizeTaskText(draft) !== "";
  const pendingLabel = pendingReminder !== null ? formatReminderLabel(pendingReminder, now) : "";
  const pendingColor =
    pendingReminder !== null ? reminderChipColor(theme, pendingReminder, false, now) : "";

  const setDraftSync = (text: string) => {
    draftRef.current = text;
    setDraft(text);
  };

  const handleDraftChange = (text: string) => {
    setDraftSync(text);
    // Typing an explicit inline token supersedes any picker-attached reminder
    // so deleting the token later never resurrects a stale pending pill.
    if (pendingReminder !== null && parseReminder(text) !== null) {
      setPendingReminder(null);
    }
  };

  // Clear right away (the add is optimistic) and keep the input editable, so
  // focus stays for the next task. Restore the text/reminder if the add fails
  // and the user hasn't started typing a replacement task.
  const submit = () => {
    const raw = normalizeTaskText(draftRef.current);
    if (!raw) return;
    const attached = parseReminder(raw) ? null : pendingReminder;
    const text = attached !== null ? setTaskReminder(raw, attached) : raw;
    setDraftSync("");
    setPendingReminder(null);
    onAdd(target.projectId, text).catch(() => {
      if (draftRef.current) return;
      setDraftSync(raw);
      if (attached !== null) setPendingReminder((current) => current ?? attached);
    });
  };

  const openComposerReminder = () => {
    const bare = stripReminder(normalizeTaskText(draftRef.current));
    openReminderPicker?.({
      taskLabel: bare || `New task in ${target.label}`,
      dueAt: activeReminder,
      onSave: (dueAt) => {
        if (parseReminder(draftRef.current) !== null) {
          setDraftSync(setTaskReminder(draftRef.current, dueAt));
          setPendingReminder(null);
        } else {
          setPendingReminder(dueAt);
        }
      },
    });
  };

  return (
    <View
      style={[
        styles.composerDock,
        {
          backgroundColor: theme.colors.surface0,
          borderBottomColor: theme.colors.border,
          paddingVertical: compact ? 10 : 14,
        },
      ]}
    >
      <View style={[styles.composerDockInner, { paddingHorizontal: gutter }]}>
        {targets && onSelectTarget ? (
          <TargetPicker
            theme={theme}
            target={target}
            targets={targets}
            onSelectTarget={onSelectTarget}
          />
        ) : null}

        <View
          style={[
            styles.composerBox,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: focused ? theme.colors.accent : theme.colors.border,
            },
          ]}
        >
          <Icon
            name="Plus"
            size={15}
            color={focused || hasDraft ? theme.colors.accent : theme.colors.foregroundMuted}
          />
          <TextInput
            value={draft}
            onChangeText={handleDraftChange}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onSubmitEditing={submit}
            submitBehavior="submit"
            returnKeyType="done"
            placeholder={`Add to ${target.label}…`}
            placeholderTextColor={theme.colors.foregroundMuted}
            accessibilityLabel={`Add a todo to ${target.label}`}
            style={[styles.composerInput, { color: theme.colors.foreground }]}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              activeReminder !== null ? "Change reminder" : "Add reminder"
            }
            hitSlop={4}
            onPress={openComposerReminder}
            style={({ pressed }) => [
              styles.submitButton,
              (activeReminder !== null || pressed) && {
                backgroundColor: theme.colors.surface2,
              },
            ]}
          >
            <Icon
              name="Bell"
              size={14}
              color={activeReminder !== null ? theme.colors.accent : theme.colors.foregroundMuted}
            />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Add todo"
            disabled={!hasDraft}
            onPress={submit}
            style={[
              styles.submitButton,
              { backgroundColor: hasDraft ? theme.colors.accent : theme.colors.surface2 },
            ]}
          >
            <Icon
              name="CornerDownLeft"
              size={12}
              color={hasDraft ? theme.colors.accentForeground : theme.colors.foregroundMuted}
            />
          </Pressable>
        </View>

        {pendingReminder !== null ? (
          <View
            style={[
              styles.composerReminderPill,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Edit pending reminder ${pendingLabel}`}
              hitSlop={{ top: 4, bottom: 4, left: 4, right: 0 }}
              onPress={openComposerReminder}
              style={styles.composerReminderLabelPress}
            >
              <Icon name="Bell" size={11} color={pendingColor} />
              <Text style={[styles.itemReminderText, { color: pendingColor }]}>
                {pendingLabel}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Clear pending reminder"
              hitSlop={{ top: 6, bottom: 6, left: 2, right: 6 }}
              onPress={() => setPendingReminder(null)}
            >
              <Icon name="X" size={11} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
        ) : null}

        {error ? (
          <Text style={[styles.error, { color: theme.colors.statusDanger }]}>{error}</Text>
        ) : null}
      </View>
    </View>
  );
}

/**
 * Shifts the surface above the software keyboard on mobile.
 * `KeyboardAvoidingView` compares its local `layout.y` (0 inside Paseo's body
 * container) against `keyboardFrame.screenY`, so we measure the container's
 * window `y` offset (status bar + host header) and pass it as
 * `keyboardVerticalOffset`.
 */
function KeyboardAvoidingSurface({
  style,
  children,
}: {
  style: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const ref = useRef<View>(null);
  const [verticalOffset, setVerticalOffset] = useState(0);

  return (
    <View
      ref={ref}
      style={styles.fill}
      onLayout={() => {
        ref.current?.measureInWindow((_x, y) => {
          if (Number.isFinite(y)) setVerticalOffset(Math.round(y));
        });
      }}
    >
      <KeyboardAvoidingView
        style={style}
        behavior="padding"
        keyboardVerticalOffset={verticalOffset}
      >
        {children}
      </KeyboardAvoidingView>
    </View>
  );
}

/** Provider + keyboard-avoiding shell shared by the screen and the panel. */
function TodoDragSurface({
  theme,
  todos,
  children,
}: {
  theme: TodoTheme;
  todos: TodoActions;
  children: ReactNode;
}) {
  return (
    <ReminderPickerProvider theme={theme}>
      <TodoDragProvider
        theme={theme}
        onDrop={(source, to) =>
          todos.move(source.file, source.item.index, source.item.text, to.file, to.toIndex)
        }
      >
        <KeyboardAvoidingSurface style={[styles.fill, { backgroundColor: theme.colors.surface0 }]}>
          {children}
        </KeyboardAvoidingSurface>
      </TodoDragProvider>
    </ReminderPickerProvider>
  );
}

export function TodoScreen({ theme, layout, navigation }: PluginScreenProps) {
  const todos = useTodos();
  const [filter, setFilter] = useState<FilterMode>("all");
  const [targetProjectId, setTargetProjectId] = useState<string | null>(null);
  const { data } = todos;

  const files = useMemo(() => (data ? [data.inbox, ...data.projects] : []), [data]);
  const scheduledEntries = useMemo(() => collectScheduledTodos(files), [files]);
  const hasOverdue = useHasOverdue(scheduledEntries);
  // The screen hides projects with no tasks; they stay in the composer's
  // target picker so the first add can still create their TODO.md.
  const visibleFiles =
    data && filter !== "reminders"
      ? visibleTodoFiles(data).filter(
          (file) => filter === "all" || (file.projectId === null) === (filter === "inbox"),
        )
      : [];
  const scheduledCount = scheduledEntries.length;
  const totalOpen = openCount(files);
  const totalItems = files.reduce((sum, file) => sum + file.items.length, 0);
  const filters: { id: FilterMode; label: string; count: number; danger?: boolean }[] = [
    { id: "all", label: "All", count: totalOpen },
    { id: "inbox", label: "Inbox", count: data ? openCount([data.inbox]) : 0 },
    { id: "projects", label: "Projects", count: data ? openCount(data.projects) : 0 },
    {
      id: "reminders",
      label: "Reminders",
      count: scheduledCount,
      danger: hasOverdue,
    },
  ];
  // Falls back to Inbox when the chosen project disappears.
  const target = files.find((file) => file.projectId === targetProjectId) ?? INBOX_TARGET;
  const gutter = layout.compact ? 16 : 28;
  const openWorkspace = navigation
    ? (workspaceId: string) => navigation.openWorkspace({ workspaceId })
    : undefined;

  return (
    <TodoDragSurface theme={theme} todos={todos}>
      <TodoComposer
        theme={theme}
        compact={layout.compact}
        gutter={gutter}
        target={target}
        targets={data ? files : [INBOX_TARGET]}
        onSelectTarget={setTargetProjectId}
        onAdd={todos.add}
        error={todos.error}
      />
      <ScrollView
        style={styles.fill}
        contentContainerStyle={[styles.screenContent, { padding: gutter }]}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.screenHeader}>
          <View style={[styles.spacedRow, styles.screenTopRow]}>
            <View
              style={[
                styles.filterBar,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              {filters.map((tab) => {
                const active = filter === tab.id;
                return (
                  <Pressable
                    key={tab.id}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: active }}
                    onPress={() => setFilter(tab.id)}
                    style={[styles.filterTab, active && { backgroundColor: theme.colors.surface2 }]}
                  >
                    <Text
                      style={[
                        styles.filterTabText,
                        {
                          color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                          fontWeight: active ? "600" : "500",
                        },
                      ]}
                    >
                      {tab.label}
                    </Text>
                    {tab.count > 0 ? (
                      <Text
                        style={[
                          styles.filterTabCount,
                          {
                            color: tab.danger
                              ? theme.colors.statusDanger
                              : active
                                ? theme.colors.accent
                                : theme.colors.foregroundMuted,
                          },
                        ]}
                      >
                        {tab.count}
                      </Text>
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
            {data ? (
              <Text style={[styles.summaryText, { color: theme.colors.foregroundMuted }]}>
                {totalOpen} open · {totalItems - totalOpen} done
              </Text>
            ) : null}
          </View>
          {totalItems > 0 ? (
            <ProgressBar theme={theme} done={totalItems - totalOpen} total={totalItems} />
          ) : null}
        </View>

        {data ? (
          filter === "reminders" ? (
            scheduledCount > 0 ? (
              <ScheduledView
                entries={scheduledEntries}
                theme={theme}
                todos={todos}
                onOpenWorkspace={openWorkspace}
              />
            ) : (
              <EmptyCard
                theme={theme}
                text="No reminders scheduled — tap the bell when adding or editing a task."
              />
            )
          ) : visibleFiles.length > 0 ? (
            visibleFiles.map((file) => (
              <TodoSection
                key={file.projectId ?? "inbox"}
                file={file}
                theme={theme}
                todos={todos}
                onOpenWorkspace={openWorkspace}
              />
            ))
          ) : (
            <EmptyCard theme={theme} text="No lists yet — add a task above to create one." />
          )
        ) : todos.error ? null : (
          <Text style={{ color: theme.colors.foregroundMuted }}>Loading…</Text>
        )}
      </ScrollView>
    </TodoDragSurface>
  );
}

/** The Explorer list: the workspace's project, or the inbox list for a workspace rooted at `~`. */
function workspaceFile(data: TodoListData, projectId: string, rootPath: string): TodoFile | null {
  const project = data.projects.find((file) => file.projectId === projectId);
  if (project) return project;
  // The server tags projects whose root resolves to `~`, symlinks included.
  if (data.homeProjectIds.includes(projectId)) return data.inbox;
  // Fallback for a project the daemon no longer lists at all.
  const homeDir = data.inbox.path.replace(/[\\/]TODO\.md$/, "");
  return rootPath.replace(/[\\/]+$/, "") === homeDir ? data.inbox : null;
}

function resolveWorkspaceFile(
  data: TodoListData | undefined,
  workspaceId: string,
  workspace?: WorkspaceRef | null,
): TodoFile | null {
  if (!data) return null;
  if (workspace) {
    return workspaceFile(data, workspace.projectId, workspace.projectRootPath);
  }
  return data.projects.find((file) => file.workspaceId === workspaceId) ?? null;
}

function WorkspaceTodoPillPopover({
  theme,
  workspaceId,
  close,
  onOpenPanel,
}: PluginButtonContentProps & {
  onOpenPanel: (workspaceId: string) => void;
}) {
  const todos = useTodos();
  const workspace = useWorkspace(workspaceId, (snapshot) => ({
    name: snapshot.title || snapshot.name,
    projectId: snapshot.projectId,
    projectRootPath: snapshot.projectRootPath,
  }));
  const file = resolveWorkspaceFile(todos.data, workspaceId, workspace);
  const openItems = file ? file.items.filter((item) => !item.done) : [];
  const currentWorkspace = file
    ? { id: workspaceId, label: workspace?.name || file.label }
    : undefined;

  return (
    <ReminderPickerProvider theme={theme}>
      <View style={styles.popover}>
        {file && openItems.length > 0 ? (
          <Card theme={theme}>
            <TodoRows
              items={openItems}
              file={file}
              group="open"
              theme={theme}
              todos={todos}
              last
              currentWorkspace={currentWorkspace}
              onOpenWorkspace={(id) => {
                close();
                onOpenPanel(id);
              }}
            />
          </Card>
        ) : null}

        {todos.error ? (
          <Text style={[styles.error, { color: theme.colors.statusDanger }]}>{todos.error}</Text>
        ) : null}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open TODO tab"
          onPress={() => {
            close();
            onOpenPanel(workspaceId);
          }}
          style={({ pressed }) => [
            styles.popoverSidebarButton,
            {
              backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon name="PanelRight" size={14} color={theme.colors.foregroundMuted} />
          <Text style={[styles.popoverSidebarButtonText, { color: theme.colors.foreground }]}>
            Open TODO tab
          </Text>
        </Pressable>
      </View>
    </ReminderPickerProvider>
  );
}

export function contributeComposerPills(client: PluginClientContext) {
  const agents = new Map<string, { id: string; workspaceId: string }>();
  const pills = new Map<
    string,
    { workspaceId: string; visible: boolean; label: string; reg: PluginButtonRegistration }
  >();
  const lifetime = new AbortController();
  let stopped = false;
  let polling = false;
  let queuedForce = false;

  const PopoverContent = (props: PluginButtonContentProps) => (
    <WorkspaceTodoPillPopover
      {...props}
      onOpenPanel={(workspaceId) =>
        client.openPanel("todos", { workspaceId, location: "explorer" })
      }
    />
  );

  const forgetAgent = (agentId: string) => {
    pills.get(agentId)?.reg.remove();
    pills.delete(agentId);
    agents.delete(agentId);
  };

  const syncAgent = (agent: { id: string; workspaceId: string }) => {
    if (stopped) return;
    const file = resolveWorkspaceFile(
      latestTodoData,
      agent.workspaceId,
      activeWorkspaceEntry(agent.workspaceId),
    );
    const count = file ? openCount([file]) : 0;
    const visible = count > 0;
    const label = count > 0 ? `TODO · ${count}` : "TODO";
    const existing = pills.get(agent.id);
    if (existing && existing.workspaceId === agent.workspaceId) {
      if (existing.visible !== visible || existing.label !== label) {
        existing.visible = visible;
        existing.label = label;
        existing.reg.update({ visible, label });
      }
      return;
    }
    existing?.reg.remove();
    const reg = client.addComposerPill({
      id: "todos",
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      button: {
        title: "TODO",
        icon: "ListTodo",
        label,
        visible,
        behavior: {
          kind: "popover",
          Content: PopoverContent,
        },
      },
    });
    pills.set(agent.id, { workspaceId: agent.workspaceId, visible, label, reg });
  };

  const syncAll = () => {
    if (stopped) return;
    for (const agent of agents.values()) syncAgent(agent);
  };

  const applyAgent = (agent: {
    id: string;
    workspaceId?: string | null;
    archivedAt?: string | null;
    internal?: boolean;
  }) => {
    if (stopped) return;
    if (!agent.workspaceId || agent.archivedAt || agent.internal) {
      forgetAgent(agent.id);
      return;
    }
    const next = { id: agent.id, workspaceId: agent.workspaceId };
    agents.set(agent.id, next);
    syncAgent(next);
  };

  dataListeners.add(syncAll);
  // Workspace archive/open events can change which file an agent resolves to.
  const offWorkspaceDir = subscribeWorkspaceDir(syncAll);

  const poll = async (force = false) => {
    if (stopped) return;
    if (polling || activeMutations > 0) {
      // Keep the forced recheck pending instead of dropping it (e.g. a `/todo`
      // add that lands mid-poll or mid-mutation).
      if (force) queuedForce = true;
      return;
    }
    if (!force && Date.now() - lastFetchAt < POLL_MS - 200) return;
    polling = true;
    lastFetchAt = Date.now();
    const epoch = mutationEpoch;
    try {
      const data = await client.rpc(listTodos, {});
      if (!stopped && activeMutations === 0 && epoch === mutationEpoch) {
        publishTodoData(data);
        // Keep any mounted surface's cache in sync too; publishTodoData only
        // reaches the non-query listeners (the pills).
        todoQueryClient?.setQueryData(LIST_KEY, data);
      }
    } catch {
      // Transient RPC or reconnect errors recover on the next poll.
    } finally {
      polling = false;
      if (queuedForce) {
        queuedForce = false;
        void poll(true);
      }
    }
  };

  const recheck = () => void poll(true);
  recheckPills = recheck;
  void poll(true);
  const timer = setInterval(() => void poll(false), POLL_MS);

  const releaseWorkspaceDir = acquireWorkspaceDirectory(client.paseo);

  void client.paseo.agents
    .list({ subscribe: {}, signal: lifetime.signal })
    .then(({ subscription }) => {
      if (stopped) return;
      subscription.subscribe({
        snapshot: ({ entries }) => {
          const seen = new Set<string>();
          for (const { agent } of entries) {
            seen.add(agent.id);
            applyAgent(agent);
          }
          for (const agentId of [...agents.keys()]) {
            if (!seen.has(agentId)) forgetAgent(agentId);
          }
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "remove") forgetAgent(update.agentId);
          else applyAgent(update.agent);
        },
      });
    })
    .catch((error: unknown) => {
      if (!lifetime.signal.aborted) console.error("[todo] agent observation failed", error);
    });

  return () => {
    stopped = true;
    if (recheckPills === recheck) recheckPills = null;
    clearInterval(timer);
    dataListeners.delete(syncAll);
    offWorkspaceDir();
    releaseWorkspaceDir();
    lifetime.abort();
    for (const pill of pills.values()) pill.reg.remove();
    pills.clear();
    agents.clear();
  };
}

export function WorkspaceTodosPanel({
  theme,
  workspaceId,
  navigation,
}: PluginWorkspacePanelProps) {
  const todos = useTodos();
  const workspace = useWorkspace(workspaceId, (snapshot) => ({
    name: snapshot.title || snapshot.name,
    projectId: snapshot.projectId,
    projectRootPath: snapshot.projectRootPath,
  }));
  const file = resolveWorkspaceFile(todos.data, workspaceId, workspace);

  if (!file) {
    return (
      <View style={[styles.fill, styles.panelMessage, { backgroundColor: theme.colors.surface0 }]}>
        <Text style={{ color: todos.error ? theme.colors.statusDanger : theme.colors.foregroundMuted }}>
          {todos.error ?? (todos.data ? "This workspace has no project TODO list." : "Loading…")}
        </Text>
      </View>
    );
  }

  return (
    <TodoDragSurface theme={theme} todos={todos}>
      <TodoComposer
        theme={theme}
        compact
        gutter={PANEL_GUTTER}
        target={file}
        onAdd={todos.add}
        error={todos.error}
      />
      <ScrollView
        style={styles.fill}
        contentContainerStyle={styles.panelContent}
        keyboardShouldPersistTaps="handled"
      >
        <TodoSection
          key={file.path}
          file={file}
          theme={theme}
          todos={todos}
          compactHeader
          currentWorkspace={{ id: workspaceId, label: workspace?.name || file.label }}
          onOpenWorkspace={
            navigation ? (id) => navigation.openWorkspace({ workspaceId: id }) : undefined
          }
        />
      </ScrollView>
    </TodoDragSurface>
  );
}

const styles = StyleSheet.create({
  fill: {
    flex: 1,
  },
  spacedRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  divider: {
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  badge: {
    minWidth: 20,
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: {
    fontSize: 11,
    fontWeight: "600",
  },
  screenContent: {
    gap: 22,
    width: "100%",
    maxWidth: 720,
    alignSelf: "center",
  },
  screenHeader: {
    gap: 10,
  },
  screenTopRow: {
    flexWrap: "wrap",
    gap: 10,
  },
  filterBar: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    maxWidth: "100%",
    padding: 3,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 2,
  },
  filterTab: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 6,
  },
  filterTabText: {
    fontSize: 12,
  },
  filterTabCount: {
    fontSize: 11,
    fontWeight: "600",
  },
  summaryText: {
    fontSize: 12,
    fontWeight: "500",
  },
  progressTrack: {
    height: 3,
    borderRadius: 999,
    overflow: "hidden",
  },
  progressFill: {
    height: "100%",
    borderRadius: 999,
  },
  panelContent: {
    padding: PANEL_GUTTER,
  },
  panelMessage: {
    padding: 16,
  },
  section: {
    gap: 8,
  },
  compactHeader: {
    gap: 6,
    paddingHorizontal: 2,
  },
  compactStatus: {
    fontSize: 12,
    fontWeight: "600",
  },
  compactDoneCount: {
    fontSize: 11,
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 2,
  },
  sectionIcon: {
    width: 28,
    height: 28,
    borderRadius: 7,
    alignItems: "center",
    justifyContent: "center",
  },
  sectionTitleBlock: {
    flex: 1,
    gap: 1,
  },
  sectionTitle: {
    fontSize: 14,
    fontWeight: "600",
  },
  sectionPath: {
    fontSize: 11,
  },
  openWorkspaceButton: {
    width: 24,
    height: 24,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  card: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  emptyCard: {
    paddingHorizontal: 14,
    paddingVertical: 16,
    alignItems: "center",
  },
  emptyText: {
    fontSize: 12.5,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingVertical: 9,
    gap: 10,
    userSelect: "none",
  },
  rowMain: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  rowTitle: {
    flex: 1,
    gap: 3,
  },
  rowTitlePress: {
    alignSelf: "flex-start",
  },
  titleText: {
    fontSize: 13.5,
    lineHeight: 19,
  },
  itemNote: {
    fontSize: 12,
    lineHeight: 16,
  },
  itemWorkspaceLink: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: 4,
    maxWidth: "100%",
  },
  itemWorkspaceText: {
    fontSize: 11.5,
    lineHeight: 15,
    fontWeight: "500",
    flexShrink: 1,
  },
  itemMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  itemReminder: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: 4,
  },
  itemReminderText: {
    fontSize: 11.5,
    lineHeight: 15,
    fontWeight: "500",
  },
  itemSourceBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    maxWidth: 160,
  },
  itemSourceText: {
    fontSize: 11,
    lineHeight: 15,
    flexShrink: 1,
  },
  scheduledGroupHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    paddingHorizontal: 2,
  },
  scheduledGroupTitle: {
    fontSize: 13.5,
    fontWeight: "600",
  },
  reminderModalContent: {
    padding: 16,
    gap: 12,
  },
  reminderModalTask: {
    fontSize: 12.5,
    paddingHorizontal: 2,
  },
  reminderPresetRow: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 8,
  },
  reminderPresetLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
  },
  reminderInlineRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  reminderPresetLabel: {
    fontSize: 13.5,
    fontWeight: "500",
  },
  reminderPresetHint: {
    fontSize: 12,
  },
  calendarSection: {
    padding: 12,
    gap: 6,
  },
  calendarHeader: {
    marginBottom: 4,
  },
  calendarMonthTitle: {
    fontSize: 13.5,
    fontWeight: "600",
    paddingLeft: 4,
  },
  calendarNav: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  calendarTodayButton: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  reminderPillText: {
    fontSize: 11.5,
    fontWeight: "500",
  },
  calendarNavButton: {
    width: 28,
    height: 28,
    borderRadius: 7,
    alignItems: "center",
    justifyContent: "center",
  },
  calendarRow: {
    flexDirection: "row",
    alignItems: "center",
  },
  calendarCell: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  calendarWeekday: {
    fontSize: 11,
    fontWeight: "500",
    paddingVertical: 2,
  },
  calendarDayButton: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  calendarDayText: {
    fontSize: 13,
  },
  timeSection: {
    borderTopWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 10,
  },
  timeStepButton: {
    width: 28,
    height: 28,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  timeInput: {
    width: 60,
    height: 28,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
    textAlign: "center",
    fontSize: 13,
    fontWeight: "600",
    paddingHorizontal: 6,
    paddingVertical: 0,
  },
  quickTimePill: {
    flex: 1,
    paddingVertical: 5,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  reminderModalFooter: {
    gap: 10,
    paddingTop: 2,
  },
  reminderPreview: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 1,
  },
  reminderPreviewText: {
    fontSize: 12,
    fontWeight: "500",
  },
  reminderRemoveButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 8,
  },
  reminderRemoveText: {
    fontSize: 13,
    fontWeight: "500",
  },
  reminderSaveButton: {
    paddingHorizontal: 18,
    paddingVertical: 8,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  reminderSaveText: {
    fontSize: 13,
    fontWeight: "600",
  },
  chevronButton: {
    alignItems: "center",
    justifyContent: "center",
  },
  rowExpand: {
    overflow: "hidden",
  },
  rowPanel: {
    // Aligns the note under the title text.
    paddingLeft: 40,
    paddingRight: 12,
    paddingBottom: 10,
    gap: 8,
  },
  noteInput: {
    minHeight: 72,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingTop: 8,
    paddingBottom: 8,
    fontSize: 12.5,
    lineHeight: 17,
    textAlignVertical: "top",
  },
  noteActions: {
    gap: 8,
  },
  noteActionsLeft: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    flex: 1,
    minWidth: 0,
    gap: 6,
  },
  noteReminderGroup: {
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  noteActionButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
  },
  noteLinkGroup: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 1,
    minWidth: 0,
  },
  noteLinkOpen: {
    paddingRight: 4,
    flexShrink: 1,
  },
  noteLinkLabel: {
    flexShrink: 1,
  },
  noteUnlinkButton: {
    paddingHorizontal: 5,
    paddingVertical: 4,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  rowActionText: {
    fontSize: 12,
    fontWeight: "500",
  },
  checkboxHit: {
    alignItems: "center",
    justifyContent: "center",
  },
  checkbox: {
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  dragLifted: {
    opacity: 0.3,
  },
  dropLine: {
    position: "absolute",
    height: 2,
    borderRadius: 1,
  },
  dragGhost: {
    position: "absolute",
    top: 0,
    height: 36,
    flexDirection: "row",
    alignItems: "center",
    // Aligns the ghost's text under the row's title text; the accent left
    // edge echoes the drop line to mark it as the piece being dragged.
    paddingLeft: 38,
    paddingRight: 12,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderLeftWidth: 2,
    opacity: 0.8,
    userSelect: "none",
  },
  dragGhostText: {
    flex: 1,
    fontSize: 13.5,
    lineHeight: 19,
  },
  editInput: {
    flex: 1,
    padding: 0,
    margin: 0,
  },
  completedBar: {
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  completedToggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  completedText: {
    fontSize: 11.5,
    fontWeight: "500",
  },
  composerDock: {
    width: "100%",
    minWidth: 0,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  composerDockInner: {
    width: "100%",
    maxWidth: 720,
    minWidth: 0,
    alignSelf: "center",
    gap: 8,
  },
  targetPickerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    width: "100%",
    minWidth: 0,
  },
  targetScroll: {
    flex: 1,
    minWidth: 0,
    maxWidth: "100%",
  },
  targetScrollButton: {
    width: 24,
    height: 24,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  targetRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    userSelect: "none",
  },
  targetChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 200,
    flexShrink: 0,
  },
  targetChipText: {
    fontSize: 12,
    fontWeight: "500",
    flexShrink: 1,
  },
  composerBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: 1,
  },
  composerInput: {
    flex: 1,
    fontSize: 13.5,
    paddingVertical: 2,
  },
  composerReminderPill: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: 6,
    paddingLeft: 9,
    paddingRight: 7,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  composerReminderLabelPress: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  submitButton: {
    width: 28,
    height: 26,
    borderRadius: 7,
    alignItems: "center",
    justifyContent: "center",
  },
  error: {
    fontSize: 12,
    paddingHorizontal: 4,
  },
  popover: {
    gap: 8,
  },
  popoverSidebarButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  popoverSidebarButtonText: {
    fontSize: 12.5,
    fontWeight: "500",
  },
});
