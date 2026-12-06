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
import { useHorizontalMouseScroll, useSuppressWebPopoverSurface } from "./web";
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
  Keyboard,
  KeyboardAvoidingView,
  Platform,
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
  composerPillPresentation,
  computeDropTarget,
  createLongPressDrag,
  clearOwnedPopover,
  defaultReminderTimeForDate,
  DRAG_SLOP_PX,
  editTodo,
  eventPoint,
  floatingPopoverPosition,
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
  paperRowTapAction,
  parseReminder,
  parseTimeInput,
  pillPopoverPlacement,
  reminderQuickPresets,
  reminderUrgency,
  pointInsideRect,
  removeTodo,
  replaceTaskTitle,
  scrollOffsetToReveal,
  setTaskReminder,
  shiftCalendarMonth,
  stepReminderTime,
  stripReminder,
  taskDisplayTitle,
  toggleTodo,
  trackTap,
  updateFile,
  visibleTodoFiles,
  type ActiveDrop,
  type DragPointEvent,
  type DragZoneRect,
  type PaperRowEditingMode,
  type ScheduledTodoEntry,
  type TapTracker,
  type TodoFile,
  type TodoItem,
  type TodoListData,
} from "../shared/todo";

const LIST_KEY = ["todo", "list"];
const MUTATION_KEY = ["todo", "mutation"];
const POLL_MS = 2000;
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

function taskMatchesStaleGuard(item: TodoItem, index: number, text: string): boolean {
  return item.index === index && item.text === text;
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
    (data, { projectId, index, text }) =>
      updateFile(data, projectId, (items) =>
        items.map((item) =>
          taskMatchesStaleGuard(item, index, text) ? { ...item, done: !item.done } : item,
        ),
      ),
    setActionError,
  );
  const edit = useTodoMutation(
    editRpc,
    (data, { projectId, index, text, newText }) =>
      updateFile(data, projectId, (items) =>
        items.map((item) =>
          taskMatchesStaleGuard(item, index, text) ? { ...item, text: newText } : item,
        ),
      ),
    setActionError,
  );
  const setNote = useTodoMutation(
    noteRpc,
    (data, { projectId, index, text, note }) =>
      updateFile(data, projectId, (items) =>
        items.map((item) =>
          taskMatchesStaleGuard(item, index, text) ? { ...item, note } : item,
        ),
      ),
    setActionError,
  );
  const link = useTodoMutation(
    linkRpc,
    (data, { projectId, index, text, workspaceId, workspaceLabel }) =>
      updateFile(data, projectId, (items) =>
        items.map((item) =>
          taskMatchesStaleGuard(item, index, text)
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
    (data, { projectId, index, text }) =>
      updateFile(data, projectId, (items) =>
        items.filter((item) => !taskMatchesStaleGuard(item, index, text)),
      ),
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

type TodoScrollContextValue = {
  reveal(view: View): void;
};

const TodoScrollContext = createContext<TodoScrollContextValue | null>(null);

/**
 * Vertical scroller shared by todo surfaces. Rows ask it to reveal their
 * expanded editing UI; measuring the scroller's own frame (instead of the
 * whole screen) keeps the target inside the keyboard-shrunk visible area.
 */
function TodoScrollView({
  children,
  contentContainerStyle,
}: {
  children: ReactNode;
  contentContainerStyle?: StyleProp<ViewStyle>;
}) {
  const scrollRef = useRef<NativeScrollView>(null);
  const frameRef = useRef<View>(null);
  const scrollOffsetRef = useRef(0);
  const revealVersion = useRef(0);
  const mounted = useRef(true);

  useEffect(
    () => () => {
      mounted.current = false;
      revealVersion.current += 1;
    },
    [],
  );

  const reveal = useCallback((view: View) => {
    const scroller = scrollRef.current;
    const frame = frameRef.current;
    if (!scroller || !frame) return;
    const version = ++revealVersion.current;
    void Promise.all([measureWindow(view), measureWindow(frame)]).then(([target, container]) => {
      if (!mounted.current || version !== revealVersion.current || !target || !container) return;
      const nextY = scrollOffsetToReveal({
        currentOffset: scrollOffsetRef.current,
        containerTop: container.y,
        containerHeight: container.h,
        targetTop: target.y,
        targetHeight: target.h,
        topMargin: 10,
        bottomMargin: 12,
      });
      if (Math.abs(nextY - scrollOffsetRef.current) > 1) {
        scroller.scrollTo({ y: nextY, animated: true });
      }
    });
  }, []);

  const contextValue = useMemo(() => ({ reveal }), [reveal]);

  return (
    <TodoScrollContext.Provider value={contextValue}>
      <View
        ref={frameRef}
        collapsable={false}
        style={styles.fill}
      >
        <ScrollView
          ref={scrollRef}
          style={styles.fill}
          contentContainerStyle={contentContainerStyle}
          keyboardShouldPersistTaps="handled"
          scrollEventThrottle={16}
          onScroll={(event) => {
            scrollOffsetRef.current = event.nativeEvent.contentOffset.y;
          }}
        >
          {children}
        </ScrollView>
      </View>
    </TodoScrollContext.Provider>
  );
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
  const rectRefreshVersion = useRef(0);
  const zoneRects = useRef<ZoneRect[]>([]);
  const containerRef = useRef<View>(null);
  const containerXYRef = useRef({ x: 0, y: 0 });
  const pointer = useRef({ x: 0, y: 0 });
  const pointerY = useRef(new Animated.Value(0)).current;
  const dragRef = useRef<ActiveDrag | null>(null);
  const dropRef = useRef<ActiveDrop | null>(null);
  const onDropRef = useLatest(onDrop);

  const refreshRects = useCallback(async (group: DragGroup) => {
    const refreshVersion = ++rectRefreshVersion.current;
    const registryVersion = zonesVersion.current;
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
    if (
      !dragRef.current ||
      refreshVersion !== rectRefreshVersion.current ||
      registryVersion !== zonesVersion.current
    ) {
      return;
    }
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
          rectRefreshVersion.current += 1;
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
  style?: StyleProp<ViewStyle>;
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
  return (
    <Modal.Content contentContainerStyle={styles.reminderModalContent}>
      <ReminderPickerForm theme={theme} request={request} onClose={onClose} />
    </Modal.Content>
  );
}

/**
 * The reminder scheduler body, shared between the full modal and the paper
 * card's inline popover. Keyed by mount: seeds its date/time draft from the
 * request once, so remounting a row's popover always starts fresh.
 */
function ReminderPickerForm({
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
    <>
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
    </>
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
          <PaperTodoRow
            key={`${entry.file.path}|${entry.item.index}`}
            item={entry.item}
            last={idx === entries.length - 1}
            theme={theme}
            file={entry.file}
            group="open"
            todos={todos}
            sourceLabel={entry.file.label}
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


type PaperPopoverRequest = {
  /** Row key that owns the floating popover; stale rows cannot dismiss another row's popover. */
  owner: string;
  anchor: { x: number; y: number };
  width: number;
  content: ReactNode;
};

/** Panel-owned floating popover channel: rows post dropdown-style tool popovers
 * here so they render above the panel (escaping the section card's clipped
 * bounds), anchored at the press point. */
const PaperPopoverContext = createContext<(request: PaperPopoverRequest | null, owner?: string) => void>(() => {});

/**
 * Floating dropdown surface anchored at the press point. Renders invisible
 * until both the host frame and the content size are measured, then places the
 * popover with `floatingPopoverPosition` (below the anchor, flipping above and
 * clamping inside the host). Height is capped to the host so tall content
 * scrolls instead of overflowing the panel.
 */
function PaperPopoverSurface({
  theme,
  request,
  hostRef,
  contentRef,
}: {
  theme: TodoTheme;
  request: PaperPopoverRequest;
  hostRef: { current: View | null };
  contentRef: { current: View | null };
}) {
  const [frame, setFrame] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);

  useEffect(() => {
    setFrame(null);
    setSize(null);
    let alive = true;
    const host = hostRef.current;
    if (!host) return;
    void measureWindow(host).then((rect) => {
      if (alive && rect) setFrame(rect);
    });
    return () => {
      alive = false;
    };
  }, [request, hostRef]);

  const maxHeight = frame ? Math.max(frame.h - 12, 120) : 320;
  const width = frame ? Math.min(request.width, Math.max(frame.w - 12, 120)) : request.width;
  let position: { left: number; top: number; opacity: number };
  if (frame && size) {
    const { x, y } = floatingPopoverPosition({
      anchor: { x: request.anchor.x - frame.x, y: request.anchor.y - frame.y },
      host: { w: frame.w, h: frame.h },
      size,
    });
    position = { left: x, top: y, opacity: 1 };
  } else {
    position = { left: 0, top: -10000, opacity: 0 };
  }

  return (
    <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
      <View
        ref={contentRef}
        collapsable={false}
        onLayout={(event) => {
          const { width: w, height: h } = event.nativeEvent.layout;
          setSize((current) =>
            current && Math.abs(current.w - w) <= 1 && Math.abs(current.h - h) <= 1
              ? current
              : { w, h },
          );
        }}
        style={[
          styles.paperFloatPopover,
          {
            backgroundColor: theme.colors.surface0,
            borderColor: theme.colors.border,
            width,
            ...position,
          },
        ]}
      >
        <ScrollView
          style={{ maxHeight }}
          contentContainerStyle={styles.paperFloatPopoverContent}
          keyboardShouldPersistTaps="handled"
        >
          {request.content}
        </ScrollView>
      </View>
    </View>
  );
}

const PaperEditingContext = createContext<{
  openKey: string | null;
  openRow: (key: string, view: View | null) => void;
  closeRow: (key: string) => void;
} | null>(null);

/**
 * Owns the open-card and tool-popover state for a paper list surface. The root
 * view observes taps so a tap outside the open card (and its popover) closes
 * the card; scrolls and drags move past the slop and never close it.
 */
function PaperEditingSurface({ theme, children }: { theme: TodoTheme; children: ReactNode }) {
  // The open card's row view is kept alongside its key so a tap anywhere in the
  // surface can be hit-tested against the card: taps outside it close the card.
  const [openRow, setOpenRow] = useState<{ key: string; view: View | null } | null>(null);
  const openRowLatest = useLatest(openRow);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const dismissVersion = useRef(0);
  const [popover, setPopover] = useState<PaperPopoverRequest | null>(null);
  const popoverLatest = useLatest(popover);
  const popoverViewRef = useRef<View>(null);
  const hostRef = useRef<View>(null);

  // Tool popovers belong to the open card: no open card, no popover.
  useEffect(() => {
    if (openRow === null) setPopover(null);
  }, [openRow]);

  const presentPopover = useCallback((request: PaperPopoverRequest | null, owner?: string) => {
    setPopover((current) => {
      // Rows close asynchronously when another card takes over. Without an
      // ownership check, the old row's cleanup would erase the new row's
      // just-opened tool popover.
      if (request === null && owner !== undefined) return clearOwnedPopover(current, owner);
      return request;
    });
  }, []);

  const openPaperRow = useCallback((key: string, view: View | null) => {
    setOpenRow({ key, view });
  }, []);
  const closePaperRow = useCallback((key: string) => {
    setOpenRow((current) => (current?.key === key ? null : current));
  }, []);

  const observeTouchStart = useCallback((event: DragPointEvent) => {
    touchStartRef.current = eventPoint(event);
  }, []);

  // Tap-outside dismissal, evaluated at touch end so scrolling (which moves
  // past the slop) never closes the card. The measure is async, so a version
  // counter plus the open-key check make sure only the latest tap's verdict
  // lands, and only if the same card is still open.
  const observeTouchEnd = useCallback(
    (event: DragPointEvent) => {
      const start = touchStartRef.current;
      touchStartRef.current = null;
      const end = eventPoint(event);
      const current = openRowLatest.current;
      if (!start || !end || !current?.view) return;
      if (Math.abs(end.x - start.x) > DRAG_SLOP_PX || Math.abs(end.y - start.y) > DRAG_SLOP_PX) {
        return;
      }
      const version = ++dismissVersion.current;
      const popoverView = popoverLatest.current ? popoverViewRef.current : null;
      void Promise.all([
        measureWindow(current.view),
        popoverView ? measureWindow(popoverView) : Promise.resolve(null),
      ]).then(([rect, popoverRect]) => {
        if (!rect || version !== dismissVersion.current) return;
        const stillOpen = openRowLatest.current;
        if (!stillOpen || stillOpen.key !== current.key) return;
        const insideCard = pointInsideRect(end, rect, 2);
        const insidePopover = popoverRect !== null && pointInsideRect(end, popoverRect, 2);
        if (!insideCard && !insidePopover) {
          setOpenRow((now) => (now?.key === current.key ? null : now));
        }
      });
    },
    [openRowLatest, popoverLatest],
  );

  const editingApi = useMemo(
    () => ({ openKey: openRow?.key ?? null, openRow: openPaperRow, closeRow: closePaperRow }),
    [openRow, openPaperRow, closePaperRow],
  );

  return (
    <PaperEditingContext.Provider value={editingApi}>
      <PaperPopoverContext.Provider value={presentPopover}>
        <View
          ref={hostRef}
          collapsable={false}
          style={styles.fill}
          onTouchStart={observeTouchStart}
          onPointerDown={observeTouchStart}
          onTouchEnd={observeTouchEnd}
          onPointerUp={observeTouchEnd}
        >
          {children}
          {popover ? (
            <PaperPopoverSurface
              theme={theme}
              request={popover}
              hostRef={hostRef}
              contentRef={popoverViewRef}
            />
          ) : null}
        </View>
      </PaperPopoverContext.Provider>
    </PaperEditingContext.Provider>
  );
}

function PaperMetaChip({
  theme,
  icon,
  label,
  color,
  onPress,
  accessibilityLabel,
}: {
  theme: TodoTheme;
  icon: string;
  label: string;
  color: string;
  onPress?: (event: DragPointEvent) => void;
  accessibilityLabel: string;
}) {
  const content = (
    <>
      <Icon name={icon} size={11} color={color} />
      <Text
        selectable={false}
        numberOfLines={1}
        style={[styles.paperMetaChipText, { color }]}
      >
        {label}
      </Text>
    </>
  );
  const chipStyle = [
    styles.paperMetaChip,
    { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
  ];
  if (!onPress) return <View style={chipStyle}>{content}</View>;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      hitSlop={4}
      onPress={onPress}
      style={({ pressed }) => [chipStyle, pressed && { backgroundColor: theme.colors.surface2 }]}
    >
      {content}
    </Pressable>
  );
}

function PaperIconButton({
  theme,
  icon,
  accessibilityLabel,
  onPress,
  active = false,
  disabled = false,
}: {
  theme: TodoTheme;
  icon: string;
  accessibilityLabel: string;
  onPress: (event: DragPointEvent) => void;
  active?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={5}
      onPress={onPress}
      style={({ pressed }) => [
        styles.paperIconButton,
        {
          backgroundColor:
            active || pressed ? theme.colors.surface2 : theme.colors.surface0,
          opacity: disabled ? 0.35 : 1,
        },
      ]}
    >
      <Icon
        name={icon}
        size={15}
        color={active ? theme.colors.accent : theme.colors.foregroundMuted}
      />
    </Pressable>
  );
}

function PaperMenuContent({
  theme,
  itemLabel,
  onDelete,
}: {
  theme: TodoTheme;
  itemLabel: string;
  onDelete: () => void;
}) {
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), 3500);
    return () => clearTimeout(timer);
  }, [armed]);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={armed ? `Confirm delete ${itemLabel}` : `Delete ${itemLabel}`}
      onPress={() => {
        if (!armed) {
          setArmed(true);
          return;
        }
        onDelete();
      }}
      style={({ pressed }) => [
        styles.paperMenuButton,
        pressed && { backgroundColor: theme.colors.surface2 },
      ]}
    >
      <Icon name="Trash2" size={13} color={theme.colors.statusDanger} />
      <Text style={[styles.paperMenuText, { color: theme.colors.statusDanger }]}>
        {armed ? "Confirm delete" : "Delete task"}
      </Text>
    </Pressable>
  );
}

function PaperTodoRow({
  item,
  last,
  theme,
  file,
  group,
  todos,
  currentWorkspace,
  onOpenWorkspace,
  compact = false,
  draggable = true,
  editingMode = "inline",
  onRequestEdit,
  sourceLabel,
}: {
  item: TodoItem;
  last: boolean;
  theme: TodoTheme;
  file: TodoFile;
  group: DragGroup;
  todos: TodoActions;
  currentWorkspace?: WorkspaceBinding;
  onOpenWorkspace?: (workspaceId: string) => void;
  compact?: boolean;
  draggable?: boolean;
  editingMode?: PaperRowEditingMode;
  onRequestEdit?: (item: TodoItem) => void;
  sourceLabel?: string;
}) {
  const [activeTool, setActiveTool] = useState<"menu" | "reminder" | null>(null);
  const [editingField, setEditingField] = useState<"title" | "note" | null>(null);
  const [titleDraft, setTitleDraft] = useState(() => taskDisplayTitle(item.text));
  const [noteDraft, setNoteDraft] = useState(item.note);
  const currentText = useRef(item.text);
  const currentNote = useRef(item.note);
  const suppressCommit = useRef(false);
  const prevPropText = useRef(item.text);
  const prevPropNote = useRef(item.note);
  const titleDraftRef = useRef(titleDraft);
  const noteDraftRef = useRef(item.note);
  const titleInputRef = useRef<NativeTextInput>(null);
  const noteInputRef = useRef<NativeTextInput>(null);
  const rowRef = useRef<View>(null);
  const lastTapRef = useRef<TapTracker | null>(null);
  const drag = useContext(TodoDragContext);
  const scroll = useContext(TodoScrollContext);
  const showPopover = useContext(PaperPopoverContext);
  const zoneKey = `${file.projectId ?? "inbox"}|${group}|${item.index}`;
  const editing = useContext(PaperEditingContext);
  const closeRowLatest = useLatest(editing?.closeRow);
  const open = editingMode === "inline" && editing?.openKey === zoneKey;
  const zoneData = useLatest({ file, group, item });
  const lifted = drag?.dragging?.key === zoneKey;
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
  const displayText = useMemo(() => taskDisplayTitle(item.text), [item.text]);
  const reminderLabel = reminder ? formatReminderLabel(reminder.dueAt, now) : "";
  const reminderColor = reminder ? reminderChipColor(theme, reminder.dueAt, item.done, now) : "";
  const noteMirrorText =
    noteDraft.length === 0 ? "\u00a0" : noteDraft.endsWith("\n") ? `${noteDraft}\u00a0` : noteDraft;

  const setTitleDraftSync = (next: string) => {
    titleDraftRef.current = next;
    setTitleDraft(next);
  };

  const setNoteDraftSync = (next: string) => {
    noteDraftRef.current = next;
    setNoteDraft(next);
  };

  const commitTitle = () => {
    if (suppressCommit.current) return;
    const prev = currentText.current;
    const next = replaceTaskTitle(prev, titleDraftRef.current);
    if (next === prev) {
      if (!normalizeTaskText(titleDraftRef.current)) {
        setTitleDraftSync(taskDisplayTitle(prev));
      }
      return;
    }
    currentText.current = next;
    todos.edit(file, item.index, prev, next);
  };

  const commitNote = () => {
    if (suppressCommit.current) return;
    const next = normalizeNoteText(noteDraftRef.current);
    if (next === currentNote.current) return;
    currentNote.current = next;
    todos.setNote(file, item.index, currentText.current, next);
  };

  const flushDrafts = () => {
    commitTitle();
    commitNote();
    return currentText.current;
  };

  const applyReminder = (base: string, dueAt: number | null) => {
    const next = setTaskReminder(base, dueAt);
    if (!next || next === base) return;
    if (currentText.current === base) currentText.current = next;
    setTitleDraftSync(taskDisplayTitle(next));
    todos.edit(file, item.index, base, next);
  };

  const closeToolPopover = () => {
    setActiveTool(null);
    showPopover(null, zoneKey);
  };

  const saveReminderFromPopover = (dueAt: number | null) => {
    const base = flushDrafts();
    applyReminder(base, dueAt);
  };

  const deleteTask = () => {
    const text = flushDrafts();
    todos.remove(file, item.index, text);
    closeToolPopover();
    editing?.closeRow(zoneKey);
  };

  const presentReminderTool = (anchor: { x: number; y: number }) => {
    flushDrafts();
    setActiveTool("reminder");
    showPopover({
      owner: zoneKey,
      anchor,
      width: 300,
      content: (
        <ReminderPickerForm
          theme={theme}
          request={{
            dueAt: parseReminder(currentText.current)?.dueAt ?? null,
            canRemove: stripReminder(currentText.current) !== "",
            onSave: saveReminderFromPopover,
          }}
          onClose={closeToolPopover}
        />
      ),
    });
  };

  const toggleReminderTool = (event: DragPointEvent) => {
    if (drag?.shouldIgnorePress()) return;
    if (activeTool === "reminder") {
      closeToolPopover();
      return;
    }
    const anchor = eventPoint(event);
    if (anchor) presentReminderTool(anchor);
  };

  const openReminderTool = (event: DragPointEvent) => {
    if (editingMode === "external" || drag?.shouldIgnorePress()) return;
    const anchor = eventPoint(event);
    if (!anchor) return;
    editing?.openRow(zoneKey, rowRef.current);
    presentReminderTool(anchor);
  };

  const toggleMenuTool = (event: DragPointEvent) => {
    if (drag?.shouldIgnorePress()) return;
    if (activeTool === "menu") {
      closeToolPopover();
      return;
    }
    const anchor = eventPoint(event);
    if (!anchor) return;
    setActiveTool("menu");
    showPopover({
      owner: zoneKey,
      anchor,
      width: 170,
      content: <PaperMenuContent theme={theme} itemLabel={item.text} onDelete={deleteTask} />,
    });
  };

  useLayoutEffect(
    () => () => {
      suppressCommit.current = true;
    },
    [],
  );

  useLayoutEffect(() => {
    if (!drag?.register || !draggable) return;
    return drag.register(zoneKey, () => {
      const view = rowRef.current;
      const { file: zoneFile, group: zoneGroup, item: zoneItem } = zoneData.current;
      return view
        ? { kind: "row", group: zoneGroup, file: zoneFile, item: zoneItem, view }
        : null;
    });
  }, [drag?.register, zoneKey, draggable, file, item]);

  if (item.text !== prevPropText.current || item.note !== prevPropNote.current) {
    const dirty =
      normalizeTaskText(titleDraft) !== taskDisplayTitle(currentText.current) ||
      normalizeNoteText(noteDraft) !== currentNote.current;
    if (!dirty) {
      prevPropText.current = item.text;
      prevPropNote.current = item.note;
      currentText.current = item.text;
      currentNote.current = item.note;
      setTitleDraftSync(taskDisplayTitle(item.text));
      setNoteDraftSync(item.note);
    }
  }

  useEffect(() => () => closeRowLatest.current?.(zoneKey), [zoneKey]);

  const wasOpen = useRef(open);

  useEffect(() => {
    if (wasOpen.current && !open) {
      flushDrafts();
      titleInputRef.current?.blur();
      noteInputRef.current?.blur();
      closeToolPopover();
      setEditingField(null);
    }
    wasOpen.current = open;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => {
      if (rowRef.current) scroll?.reveal(rowRef.current);
    }, 120);
    const subscriptions = [
      Keyboard.addListener("keyboardDidShow", () => {
        if (rowRef.current) scroll?.reveal(rowRef.current);
      }),
      Keyboard.addListener("keyboardDidChangeFrame", () => {
        if (rowRef.current) scroll?.reveal(rowRef.current);
      }),
    ];
    return () => {
      clearTimeout(timer);
      for (const subscription of subscriptions) subscription.remove();
    };
  }, [open, scroll]);

  useEffect(() => {
    if (lifted && open) closeCard();
  }, [lifted]);

  // A tool popover can double the card's height; reveal the row again once it
  // finishes expanding so the popover is not left below the fold.
  useEffect(() => {
    if (!open || !activeTool) return;
    const timer = setTimeout(() => {
      if (rowRef.current) scroll?.reveal(rowRef.current);
    }, 120);
    return () => clearTimeout(timer);
  }, [activeTool, open, scroll]);

  const openCard = () => {
    if (editingMode === "external" || drag?.shouldIgnorePress()) return;
    editing?.openRow(zoneKey, rowRef.current);
  };

  const activateRowTap = (doubleTap: boolean) => {
    const action = paperRowTapAction(editingMode, doubleTap);
    if (action === "open-card") openCard();
    else if (action === "open-external-editor") onRequestEdit?.(item);
  };

  const closeCard = () => {
    flushDrafts();
    titleInputRef.current?.blur();
    noteInputRef.current?.blur();
    closeToolPopover();
    setEditingField(null);
    editing?.closeRow(zoneKey);
  };

  const detectDoubleTap = (event: DragPointEvent) => {
    const point = eventPoint(event);
    if (!point) return;
    const result = trackTap(lastTapRef.current, { x: point.x, y: point.y, time: Date.now() });
    lastTapRef.current = { last: result.last, completed: result.completed };
    if (result.double) activateRowTap(true);
  };

  const resetTitleDraft = () => {
    setTitleDraftSync(taskDisplayTitle(currentText.current));
  };

  const resetNoteDraft = () => {
    setNoteDraftSync(currentNote.current);
  };

  const toggleDone = () => {
    if (drag?.shouldIgnorePress()) return;
    const text = flushDrafts();
    todos.toggle(file, item.index, text);
  };

  const toggleWorkspaceLink = () => {
    const text = flushDrafts();
    if (boundWorkspaceId) {
      todos.link(file, item.index, text, null);
    } else if (currentWorkspace) {
      todos.link(file, item.index, text, currentWorkspace);
    }
  };

  const armRowDrag = (event: DragPointEvent) => {
    if (!drag || !draggable || open || editingField) return;
    const point = eventPoint(event);
    if (point) drag.armDrag(zoneKey, point.x, point.y);
  };

  const collapsedMeta = reminder || boundWorkspaceId || sourceLabel;
  const singleTapAction = paperRowTapAction(editingMode, false);
  const collapsedTextContent = (
    <>
      <Text
        selectable={false}
        style={[
          styles.paperTitlePreview,
          {
            color: item.done ? theme.colors.foregroundMuted : theme.colors.foreground,
            textDecorationLine: item.done ? "line-through" : "none",
          },
        ]}
      >
        {displayText}
      </Text>
      {item.note ? (
        <Text
          selectable={false}
          numberOfLines={2}
          style={[styles.paperNotePreview, { color: theme.colors.foregroundMuted }]}
        >
          {item.note}
        </Text>
      ) : null}
    </>
  );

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
      {open ? (
        <View style={[styles.paperCardOuter, compact && styles.paperCardOuterCompact]}>
          <View
            style={[
              styles.paperCard,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <View style={[styles.paperBody, compact && styles.paperBodyCompact]}>
              <Pressable
                accessibilityRole="checkbox"
                accessibilityState={{ checked: item.done }}
                accessibilityLabel={`${item.done ? "Uncheck" : "Check off"} ${item.text}`}
                hitSlop={8}
                onPress={toggleDone}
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
              <View style={styles.paperContent}>
                <TextInput
                  ref={titleInputRef}
                  value={titleDraft}
                  onChangeText={setTitleDraftSync}
                  onFocus={() => setEditingField("title")}
                  onBlur={() => {
                    commitTitle();
                    setEditingField((current) => (current === "title" ? null : current));
                  }}
                  onSubmitEditing={() => {
                    commitTitle();
                    titleInputRef.current?.blur();
                  }}
                  onKeyPress={({ nativeEvent }) => {
                    if (nativeEvent.key === "Escape") {
                      resetTitleDraft();
                      titleInputRef.current?.blur();
                    }
                  }}
                  returnKeyType="done"
                  accessibilityLabel={`Edit ${item.text}`}
                  style={[
                    styles.paperTitleInput,
                    {
                      color: item.done ? theme.colors.foregroundMuted : theme.colors.foreground,
                      textDecorationLine: item.done ? "line-through" : "none",
                    },
                  ]}
                />
                <View style={styles.paperNoteFrame}>
                  <Text
                    aria-hidden
                    selectable={false}
                    style={[styles.paperNoteText, styles.paperNoteMirror]}
                  >
                    {noteMirrorText}
                  </Text>
                  <TextInput
                    ref={noteInputRef}
                    value={noteDraft}
                    onChangeText={setNoteDraftSync}
                    multiline
                    onFocus={() => {
                      setEditingField("note");
                      if (rowRef.current) scroll?.reveal(rowRef.current);
                    }}
                    onBlur={() => {
                      commitNote();
                      setEditingField((current) => (current === "note" ? null : current));
                    }}
                    onKeyPress={({ nativeEvent }) => {
                      if (nativeEvent.key === "Escape") {
                        resetNoteDraft();
                        noteInputRef.current?.blur();
                      }
                    }}
                    placeholder="Add a note…"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    accessibilityLabel={`Note for ${item.text}`}
                    style={[
                      styles.paperNoteText,
                      styles.paperNoteInput,
                      { color: theme.colors.foreground },
                    ]}
                  />
                </View>
                <View style={styles.paperFooter}>
                  <View style={styles.paperActionRow}>
                    <PaperIconButton
                      theme={theme}
                      icon="Bell"
                      accessibilityLabel={`Set reminder for ${displayText}`}
                      onPress={toggleReminderTool}
                      active={activeTool === "reminder" || reminder !== null}
                    />
                    {boundWorkspaceId || currentWorkspace ? (
                      <PaperIconButton
                        theme={theme}
                        icon="Link2"
                        accessibilityLabel={
                          boundWorkspaceId
                            ? `Unlink workspace ${boundWorkspaceLabel}`
                            : `Link workspace ${currentWorkspace?.label}`
                        }
                        onPress={toggleWorkspaceLink}
                        active={boundWorkspaceId !== null}
                      />
                    ) : null}
                    <PaperIconButton
                      theme={theme}
                      icon="Ellipsis"
                      accessibilityLabel={`More actions for ${displayText}`}
                      onPress={toggleMenuTool}
                      active={activeTool === "menu"}
                    />
                  </View>
                  <View style={styles.paperMetaArea}>
                    {reminder ? (
                      <PaperMetaChip
                        theme={theme}
                        icon="Bell"
                        label={reminderLabel}
                        color={reminderColor}
                        accessibilityLabel={`Change reminder ${reminderLabel}`}
                        onPress={toggleReminderTool}
                      />
                    ) : null}
                    {boundWorkspaceId && boundWorkspaceLabel ? (
                      <PaperMetaChip
                        theme={theme}
                        icon={boundWorkspaceArchived ? "Archive" : "Link2"}
                        label={boundWorkspaceLabel}
                        color={
                          boundWorkspaceArchived ? theme.colors.foregroundMuted : theme.colors.accent
                        }
                        accessibilityLabel={
                          canOpenBoundWorkspace
                            ? `Open workspace ${boundWorkspaceLabel}`
                            : `Workspace ${boundWorkspaceLabel}`
                        }
                        onPress={
                          canOpenBoundWorkspace
                            ? () => {
                                flushDrafts();
                                onOpenWorkspace!(boundWorkspaceId);
                              }
                            : undefined
                        }
                      />
                    ) : null}
                  </View>
                </View>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Close details of ${item.text}`}
                hitSlop={7}
                onPress={closeCard}
                style={({ pressed }) => [
                  styles.paperCloseButton,
                  pressed && { backgroundColor: theme.colors.surface2 },
                ]}
              >
                <Icon name="ChevronUp" size={14} color={theme.colors.foregroundMuted} />
              </Pressable>
            </View>
          </View>
        </View>
      ) : (
        <View
          style={[styles.paperCollapsedRow, compact && styles.paperCollapsedRowCompact]}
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
            onPress={toggleDone}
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
          <View
            style={styles.paperCollapsedContent}
            onTouchEnd={detectDoubleTap}
            onPointerUp={detectDoubleTap}
          >
            {singleTapAction === "open-card" ? (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: open }}
                accessibilityLabel={`Open ${item.text}`}
                hitSlop={4}
                onPress={() => activateRowTap(false)}
                style={({ pressed }) => [
                  styles.paperCollapsedTextPress,
                  pressed && { opacity: 0.72 },
                ]}
              >
                {collapsedTextContent}
              </Pressable>
            ) : (
              <View style={styles.paperCollapsedTextPress}>{collapsedTextContent}</View>
            )}
            {collapsedMeta ? (
              <View style={styles.paperCollapsedMeta}>
                {sourceLabel ? (
                  <PaperMetaChip
                    theme={theme}
                    icon={file.projectId ? "FolderGit2" : "Inbox"}
                    label={sourceLabel}
                    color={theme.colors.foregroundMuted}
                    accessibilityLabel={`List ${sourceLabel}`}
                  />
                ) : null}
                {reminder ? (
                  <PaperMetaChip
                    theme={theme}
                    icon="Bell"
                    label={reminderLabel}
                    color={reminderColor}
                    accessibilityLabel={
                      editingMode === "inline"
                        ? `Change reminder ${reminderLabel}`
                        : `Reminder ${reminderLabel}`
                    }
                    onPress={editingMode === "inline" ? openReminderTool : undefined}
                  />
                ) : null}
                {boundWorkspaceId && boundWorkspaceLabel ? (
                  <PaperMetaChip
                    theme={theme}
                    icon={boundWorkspaceArchived ? "Archive" : "Link2"}
                    label={boundWorkspaceLabel}
                    color={boundWorkspaceArchived ? theme.colors.foregroundMuted : theme.colors.accent}
                    accessibilityLabel={
                      canOpenBoundWorkspace
                        ? `Open workspace ${boundWorkspaceLabel}`
                        : `Workspace ${boundWorkspaceLabel}`
                    }
                    onPress={
                      canOpenBoundWorkspace
                        ? () => {
                            flushDrafts();
                            onOpenWorkspace!(boundWorkspaceId);
                          }
                        : undefined
                    }
                  />
                ) : null}
              </View>
            ) : null}
          </View>
        </View>
      )}
    </View>
  );
}

function PaperTodoRows({
  items,
  file,
  group,
  theme,
  todos,
  last,
  currentWorkspace,
  onOpenWorkspace,
  compact = false,
  draggable = true,
  editingMode = "inline",
  onRequestEdit,
}: {
  items: TodoItem[];
  file: TodoFile;
  group: DragGroup;
  theme: TodoTheme;
  todos: TodoActions;
  last: boolean;
  currentWorkspace?: WorkspaceBinding;
  onOpenWorkspace?: (workspaceId: string) => void;
  compact?: boolean;
  draggable?: boolean;
  editingMode?: PaperRowEditingMode;
  onRequestEdit?: (item: TodoItem) => void;
}) {
  return items.map((item, idx) => (
    <PaperTodoRow
      key={item.index}
      item={item}
      last={last && idx === items.length - 1}
      theme={theme}
      file={file}
      group={group}
      todos={todos}
      currentWorkspace={currentWorkspace}
      onOpenWorkspace={onOpenWorkspace}
      compact={compact}
      draggable={draggable}
      editingMode={editingMode}
      onRequestEdit={onRequestEdit}
    />
  ));
}

/** Project/inbox identity header for multi-list surfaces like the TODO screen. */
function TodoFileHeader({
  file,
  theme,
  openCount,
  onOpenWorkspace,
}: {
  file: TodoFile;
  theme: TodoTheme;
  openCount: number;
  onOpenWorkspace?: (workspaceId: string) => void;
}) {
  const isInbox = file.projectId === null;
  return (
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
      {openCount > 0 ? (
        <CountBadge theme={theme} count={openCount} foreground />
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
  );
}

function PaperTodoSection({
  file,
  theme,
  todos,
  currentWorkspace,
  onOpenWorkspace,
  compact = false,
  header = "compact",
}: {
  file: TodoFile;
  theme: TodoTheme;
  todos: TodoActions;
  currentWorkspace?: WorkspaceBinding;
  onOpenWorkspace?: (workspaceId: string) => void;
  compact?: boolean;
  header?: "compact" | "file";
}) {
  const [showDone, setShowDone] = useState(false);
  const openItems = file.items.filter((item) => !item.done);
  const doneItems = file.items.filter((item) => item.done);
  const total = file.items.length;
  const drag = useContext(TodoDragContext);
  const registerZone = drag?.register;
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
      {header === "file" ? (
        <TodoFileHeader
          file={file}
          theme={theme}
          openCount={openItems.length}
          onOpenWorkspace={onOpenWorkspace}
        />
      ) : (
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
      )}

      {file.error ? (
        <EmptyCard theme={theme} text={file.error} danger />
      ) : total === 0 ? (
        <EmptyCard theme={theme} text="No tasks yet — add one above." />
      ) : (
        <Card theme={theme} style={{ backgroundColor: theme.colors.surface0 }}>
          <PaperTodoRows
            items={openItems}
            file={file}
            group="open"
            theme={theme}
            todos={todos}
            last={doneItems.length === 0}
            currentWorkspace={currentWorkspace}
            onOpenWorkspace={onOpenWorkspace}
            compact={compact}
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
                <PaperTodoRows
                  items={doneItems}
                  file={file}
                  group="done"
                  theme={theme}
                  todos={todos}
                  last
                  currentWorkspace={currentWorkspace}
                  onOpenWorkspace={onOpenWorkspace}
                  compact={compact}
                />
              ) : null}
            </View>
          ) : null}
        </Card>
      )}
    </View>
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
        behavior={Platform.OS === "ios" ? "padding" : "height"}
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
      <PaperEditingSurface theme={theme}>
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
      <TodoScrollView contentContainerStyle={[styles.screenContent, { padding: gutter }]}>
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
              <PaperTodoSection
                key={file.projectId ?? "inbox"}
                file={file}
                theme={theme}
                todos={todos}
                onOpenWorkspace={openWorkspace}
                compact={layout.compact}
                header="file"
              />
            ))
          ) : (
            <EmptyCard theme={theme} text="No lists yet — add a task above to create one." />
          )
        ) : todos.error ? null : (
          <Text style={{ color: theme.colors.foregroundMuted }}>Loading…</Text>
        )}
      </TodoScrollView>
      </PaperEditingSurface>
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

// Sample until the host finishes placing the surface, but never long enough
// to matter if measurements never settle (a copy that cannot be classified
// stays visible rather than disappearing).
const PILL_PLACEMENT_SAMPLE_MS = 40;
const PILL_PLACEMENT_SAMPLE_LIMIT = 20;
const PILL_PLACEMENT_TIMEOUT_MS = PILL_PLACEMENT_SAMPLE_MS * PILL_PLACEMENT_SAMPLE_LIMIT;

/**
 * Suppresses the duplicate popover a hidden composer mount spawns at the
 * window's top-left corner (getpaseo/paseo#11746). The host shares one pill's
 * open state across every mounted copy of the composer track; the copy living
 * in a hidden retained tab anchors at the window origin, so the host flips
 * `side="top"` to `"bottom"` and places its surface into the top-left corner.
 * Both copies render this same content, so each copy classifies itself by
 * measuring its own window position once laid out and placed:
 *
 * - "measuring": children render at natural size but transparent and
 *   non-interactive, so the host's placement pass still measures the real box.
 * - "corner": children unmount, the content view collapses, and on web the
 *   enclosing host `MenuOverlay` (surface chrome + duplicate backdrop) hides.
 * - "anchored": the genuine copy fades in.
 *
 * Compact layouts present bottom sheets instead of anchored surfaces, so the
 * guard only runs on wide layouts; sheets are out of the host bug's scope.
 */
function usePillCornerGuard(enabled: boolean) {
  const ref = useRef<View>(null);
  const [prevEnabled, setPrevEnabled] = useState(enabled);
  const [placement, setPlacement] = useState<"measuring" | "corner" | "anchored">(
    enabled ? "measuring" : "anchored",
  );
  if (prevEnabled !== enabled) {
    setPrevEnabled(enabled);
    setPlacement(enabled ? "measuring" : "anchored");
  }
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let settled = false;
    let samples = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let deadline: ReturnType<typeof setTimeout> | null = null;
    const finish = (next: "corner" | "anchored") => {
      if (cancelled || settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (deadline) clearTimeout(deadline);
      setPlacement(next);
    };
    // Overall deadline ensures fail-open visibility even if `measureInWindow`
    // never invokes its callback (e.g. detached native node).
    deadline = setTimeout(() => finish("anchored"), PILL_PLACEMENT_TIMEOUT_MS);
    const sample = async () => {
      const view = ref.current;
      const rect = view ? await measureWindow(view) : null;
      if (cancelled || settled) return;
      if (rect) {
        const kind = pillPopoverPlacement(rect);
        if (kind !== "offscreen") {
          finish(kind === "corner" ? "corner" : "anchored");
          return;
        }
      }
      samples += 1;
      if (samples >= PILL_PLACEMENT_SAMPLE_LIMIT) {
        finish("anchored");
        return;
      }
      timer = setTimeout(() => void sample(), PILL_PLACEMENT_SAMPLE_MS);
    };
    void sample();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      if (deadline) clearTimeout(deadline);
    };
  }, [enabled]);

  const hidden = enabled && placement !== "anchored";
  const collapsed = enabled && placement === "corner";
  useSuppressWebPopoverSurface(ref, collapsed);
  return { ref, hidden, collapsed };
}

function WorkspaceTodoPillPopover({
  theme,
  layout,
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

  const content = (
    <>
      {file && openItems.length > 0 ? (
        <Card theme={theme}>
          <PaperTodoRows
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
            compact={layout.compact}
            draggable={false}
            editingMode="external"
            onRequestEdit={() => {
              close();
              onOpenPanel(workspaceId);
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
    </>
  );

  const guard = usePillCornerGuard(!layout.compact);

  // Pill rows are read-only, so there is no expanded editor to reveal here.
  // In particular, compact hosts already provide a BottomSheetScrollView;
  // nesting another vertical scroller makes the mobile sheet hard to scroll.
  return (
    <View
      ref={guard.ref}
      collapsable={false}
      pointerEvents={guard.hidden ? "none" : "auto"}
      style={[
        styles.popover,
        guard.hidden && styles.popoverHidden,
        guard.collapsed && styles.popoverCollapsed,
      ]}
    >
      {guard.collapsed ? null : content}
    </View>
  );
}

export function contributeComposerPills(client: PluginClientContext) {
  const agents = new Map<string, { id: string; workspaceId: string }>();
  const pills = new Map<
    string,
    { workspaceId: string; visible: boolean; label: string; reg: PluginButtonRegistration }
  >();
  // Popovers may be duplicated by compact/overflow hosts, so this is a
  // refcount rather than a boolean. While any instance is mounted, the pill
  // must remain registered even when its open-task count reaches zero.
  const openPopovers = new Map<string, number>();
  const lifetime = new AbortController();
  let stopped = false;
  let polling = false;
  let queuedForce = false;
  let agentSubscription: { release(): Promise<void> } | null = null;

  const PopoverContent = (props: PluginButtonContentProps) => {
    const agentId = props.context === "agent" ? props.agentId : null;
    useEffect(() => {
      if (!agentId) return;
      openPopovers.set(agentId, (openPopovers.get(agentId) ?? 0) + 1);
      return () => {
        const remaining = (openPopovers.get(agentId) ?? 0) - 1;
        if (remaining > 0) openPopovers.set(agentId, remaining);
        else openPopovers.delete(agentId);
        const agent = agents.get(agentId);
        if (agent) syncAgent(agent);
      };
    }, [agentId]);
    return (
      <WorkspaceTodoPillPopover
        {...props}
        onOpenPanel={(workspaceId) =>
          client.openPanel("todos", { workspaceId, location: "explorer" })
        }
      />
    );
  };

  const forgetAgent = (agentId: string) => {
    pills.get(agentId)?.reg.remove();
    pills.delete(agentId);
    agents.delete(agentId);
    openPopovers.delete(agentId);
  };

  const syncAgent = (agent: { id: string; workspaceId: string }) => {
    if (stopped) return;
    const file = resolveWorkspaceFile(
      latestTodoData,
      agent.workspaceId,
      activeWorkspaceEntry(agent.workspaceId),
    );
    const count = file ? openCount([file]) : 0;
    const { visible, label } = composerPillPresentation(
      count,
      (openPopovers.get(agent.id) ?? 0) > 0,
    );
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
    if (stopped || agents.size === 0) return;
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
      if (stopped) {
        void subscription.release();
        return;
      }
      agentSubscription = subscription;
      subscription.subscribe({
        snapshot: ({ entries }) => {
          const hadAgents = agents.size > 0;
          const seen = new Set<string>();
          for (const { agent } of entries) {
            seen.add(agent.id);
            applyAgent(agent);
          }
          for (const agentId of [...agents.keys()]) {
            if (!seen.has(agentId)) forgetAgent(agentId);
          }
          if (!hadAgents && agents.size > 0) void poll(true);
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          const hadAgents = agents.size > 0;
          const update = message.payload;
          if (update.kind === "remove") forgetAgent(update.agentId);
          else applyAgent(update.agent);
          if (!hadAgents && agents.size > 0) void poll(true);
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
    void agentSubscription?.release();
    agentSubscription = null;
    for (const pill of pills.values()) pill.reg.remove();
    pills.clear();
    agents.clear();
    openPopovers.clear();
  };
}

export function WorkspaceTodosPanel({
  theme,
  layout,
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
      <PaperEditingSurface theme={theme}>
        <TodoComposer
          theme={theme}
          compact
          gutter={PANEL_GUTTER}
          target={file}
          onAdd={todos.add}
          error={todos.error}
        />
        <TodoScrollView contentContainerStyle={styles.panelContent}>
          <PaperTodoSection
            key={file.path}
            file={file}
            theme={theme}
            todos={todos}
            currentWorkspace={{ id: workspaceId, label: workspace?.name || file.label }}
            onOpenWorkspace={
              navigation ? (id) => navigation.openWorkspace({ workspaceId: id }) : undefined
            }
            compact={layout.compact}
          />
        </TodoScrollView>
      </PaperEditingSurface>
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
  itemReminderText: {
    fontSize: 11.5,
    lineHeight: 15,
    fontWeight: "500",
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
  paperCollapsedRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  paperCollapsedRowCompact: {
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  paperCollapsedContent: {
    flex: 1,
    minWidth: 0,
    paddingVertical: 1,
  },
  paperCollapsedTextPress: {
    alignSelf: "flex-start",
    maxWidth: "100%",
    gap: 3,
  },
  paperTitlePreview: {
    fontSize: 13.5,
    lineHeight: 19,
    fontWeight: "500",
  },
  paperNotePreview: {
    fontSize: 12,
    lineHeight: 16,
  },
  paperCollapsedMeta: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 5,
    marginTop: 5,
  },
  paperMetaChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    maxWidth: 150,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  paperMetaChipText: {
    flexShrink: 1,
    fontSize: 10.5,
    fontWeight: "500",
  },
  paperCardOuter: {
    paddingHorizontal: 7,
    paddingVertical: 7,
  },
  paperCardOuterCompact: {
    paddingHorizontal: 5,
    paddingVertical: 5,
  },
  paperCard: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  paperBody: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
    paddingHorizontal: 12,
    paddingTop: 12,
    paddingBottom: 10,
  },
  paperBodyCompact: {
    gap: 8,
    paddingHorizontal: 10,
    paddingTop: 10,
    paddingBottom: 9,
  },
  paperContent: {
    flex: 1,
    minWidth: 0,
  },
  paperCloseButton: {
    width: 26,
    height: 26,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    marginTop: -1,
  },
  paperTitleInput: {
    padding: 0,
    margin: 0,
    borderWidth: 0,
    backgroundColor: "transparent",
    fontSize: 14,
    lineHeight: 20,
    fontWeight: "600",
    outlineWidth: 0,
    outlineColor: "transparent",
  },
  paperNoteFrame: {
    position: "relative",
    minHeight: 42,
    marginTop: 6,
  },
  paperNoteText: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  paperNoteMirror: {
    opacity: 0,
  },
  paperNoteInput: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    padding: 0,
    margin: 0,
    borderWidth: 0,
    backgroundColor: "transparent",
    textAlignVertical: "top",
    outlineWidth: 0,
    outlineColor: "transparent",
  },
  paperFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 7,
    marginTop: 9,
  },
  paperMetaArea: {
    flex: 1,
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 5,
    minWidth: 90,
  },
  paperActionRow: {
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  paperIconButton: {
    width: 30,
    height: 30,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
  },
  paperFloatPopover: {
    position: "absolute",
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    // Raised above the rows; shadow is web-only, elevation covers Android.
    shadowColor: "#000",
    shadowOpacity: 0.18,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 6,
    zIndex: 10,
  },
  paperFloatPopoverContent: {
    padding: 8,
    gap: 8,
  },
  paperMenuButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    paddingHorizontal: 9,
    paddingVertical: 7,
    borderRadius: 7,
  },
  paperMenuText: {
    fontSize: 12,
    fontWeight: "500",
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
    // The browser focus ring would sit right inside the composer box's border
    // and read as a double frame; the accent border color already marks focus.
    outlineWidth: 0,
    outlineColor: "transparent",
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
  popoverHidden: {
    // Transparent while placement is being classified; layout is unaffected,
    // so the host still measures the real content box.
    opacity: 0,
  },
  popoverCollapsed: {
    // Collapses the plugin's own content box when classified as the corner
    // duplicate; on web, `useSuppressWebPopoverSurface` also hides the
    // enclosing host `MenuOverlay` (chrome + duplicate backdrop).
    width: 0,
    height: 0,
    overflow: "hidden",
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
