import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import type {
  PluginHandlerContext,
  PluginNotificationSendInput,
  PluginServerContext,
} from "@getpaseo/plugin/server";

// The server module reads homedir() at load time, so point HOME at a sandbox
// before importing it. Nothing here touches the real ~/TODO.md.
const SANDBOX = mkdtempSync(join(tmpdir(), "paseo-todo-test-"));
const HOME = join(SANDBOX, "home");
const ROOT = join(SANDBOX, "project");
const FILE = join(ROOT, "TODO.md");
mkdirSync(HOME);
process.env.HOME = HOME;

const server = await import("../server/todo");
const reminders = await import("../server/reminders");
const serverEntry = await import("../index.server");

type FakeProject = { projectId: string; projectRootPath: string; projectDisplayName: string };

let projects: FakeProject[] = [];
let listDelays: number[] = [];
let projectListCalls = 0;
let workspaceEntries: Array<{
  id: string;
  projectId: string;
  name?: string;
  title?: string | null;
  archivingAt?: null;
  internal?: boolean;
  background?: boolean;
}> = [];

const ctx = {
  paseo: {
    workspaces: { list: async () => ({ entries: workspaceEntries }) },
    projects: {
      list: async () => {
        projectListCalls += 1;
        const delay = listDelays.shift() ?? 0;
        if (delay) await new Promise((done) => setTimeout(done, delay));
        return { projects };
      },
    },
  },
} as unknown as PluginHandlerContext;

const P = "p1";

// Pure client helpers tested here so the screen's visibility, optimistic move,
// and long-press drag gesture rules cannot regress. The server tests below
// keep exercising the RPC layer.
const {
  bucketScheduledTodos,
  buildCalendarMonth,
  calendarDayDiff,
  canConsumeHorizontalWheelDelta,
  collectScheduledTodos,
  clearOwnedPopover,
  composerPillPresentation,
  computeDropTarget,
  createHorizontalDragScroll,
  createLongPressDrag,
  defaultReminderTimeForDate,
  DRAG_HOLD_MS,
  DRAG_SLOP_PX,
  DRAG_SUPPRESS_PRESS_MS,
  eventPoint,
  formatCalendarMonthTitle,
  formatReminderLabel,
  floatingPopoverPosition,
  formatReminderToken,
  formatTimeHHMM,
  HORIZONTAL_DRAG_SLOP_PX,
  localDueAt,
  moveInData,
  normalizeReminderDueAt,
  parseReminder,
  paperRowTapAction,
  parseTimeInput,
  pathFor,
  pointInsideRect,
  reminderQuickPresets,
  reminderUrgency,
  replaceTaskTitle,
  scrollOffsetToReveal,
  setTaskReminder,
  shiftCalendarMonth,
  stepReminderTime,
  stripReminder,
  TAP_DEDUPE_MS,
  trackTap,
  updateFile,
  visibleTodoFiles,
  wheelDeltaToHorizontalPx,
} = await import("../shared/todo");
type TodoFile = import("../shared/todo").TodoFile;
type TodoListData = import("../shared/todo").TodoListData;

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const fileFor = (projectId: string | null, ...doneFlags: boolean[]): TodoFile => ({
  projectId,
  workspaceId: null,
  label: projectId ?? "Inbox",
  path: projectId === null ? join(HOME, "TODO.md") : join(ROOT, projectId, "TODO.md"),
  canonicalPath: projectId === null ? join(HOME, "TODO.md") : join(ROOT, projectId, "TODO.md"),
  items: doneFlags.map((done, index) => ({
    index,
    text: `t${index}`,
    done,
    note: "",
    workspaceId: null,
    workspaceLabel: null,
  })),
});

describe("composerPillPresentation", () => {
  test("hides an empty pill once its popover is closed", () => {
    assert.deepEqual(composerPillPresentation(0, false), { visible: false, label: "TODO" });
  });

  test("keeps an empty pill visible while its popover is open", () => {
    assert.deepEqual(composerPillPresentation(0, true), { visible: true, label: "TODO" });
  });

  test("shows the open count regardless of popover state", () => {
    assert.deepEqual(composerPillPresentation(3, false), { visible: true, label: "TODO · 3" });
    assert.deepEqual(composerPillPresentation(3, true), { visible: true, label: "TODO · 3" });
  });
});

describe("visibleTodoFiles", () => {
  test("projects without tasks are hidden; inbox and non-empty projects stay", () => {
    const files = visibleTodoFiles({
      inbox: fileFor(null, false),
      projects: [fileFor(P, true), fileFor("p2"), fileFor("p3", false, true)],
      homeProjectIds: [],
    });
    assert.deepEqual(
      files.map((file) => file.projectId),
      [null, P, "p3"],
    );
  });

  test("a project whose tasks are all completed still shows", () => {
    const files = visibleTodoFiles({
      inbox: fileFor(null),
      projects: [fileFor(P, true, true)],
      homeProjectIds: [],
    });
    assert.deepEqual(
      files.map((file) => file.projectId),
      [null, P],
    );
  });

  test("a project whose file failed to read still shows so the error is visible", () => {
    const files = visibleTodoFiles({
      inbox: fileFor(null),
      projects: [{ ...fileFor(P), error: "EISDIR" }],
      homeProjectIds: [],
    });
    assert.deepEqual(
      files.map((file) => file.projectId),
      [null, P],
    );
  });

  test("inbox still shows when every list is empty", () => {
    const files = visibleTodoFiles({
      inbox: fileFor(null),
      projects: [fileFor(P), fileFor("p2")],
      homeProjectIds: [],
    });
    assert.deepEqual(
      files.map((file) => file.projectId),
      [null],
    );
  });
});

describe("scrollOffsetToReveal", () => {
  const base = {
    currentOffset: 40,
    containerTop: 100,
    containerHeight: 300,
    topMargin: 10,
    bottomMargin: 12,
  };

  test("keeps the offset when the target is already fully visible", () => {
    assert.equal(scrollOffsetToReveal({ ...base, targetTop: 150, targetHeight: 50 }), 40);
  });

  test("scrolls down only enough to reveal a clipped bottom edge", () => {
    assert.equal(scrollOffsetToReveal({ ...base, targetTop: 350, targetHeight: 60 }), 62);
  });

  test("scrolls up only enough to reveal a clipped top edge", () => {
    assert.equal(scrollOffsetToReveal({ ...base, targetTop: 90, targetHeight: 30 }), 20);
  });

  test("aligns a target taller than the viewport to the top", () => {
    assert.equal(scrollOffsetToReveal({ ...base, targetTop: 150, targetHeight: 400 }), 80);
  });

  test("never scrolls before the start of the content", () => {
    assert.equal(
      scrollOffsetToReveal({ ...base, currentOffset: 10, targetTop: 0, targetHeight: 20 }),
      0,
    );
  });
});

describe("long-press drag gesture", () => {
  test("eventPoint extracts coordinates from pointer, responder, and DOM touch events", () => {
    assert.deepEqual(eventPoint({ nativeEvent: { pageX: 12, pageY: 34 } }), { x: 12, y: 34 });
    assert.deepEqual(
      eventPoint({ nativeEvent: { touches: [{ pageX: 50, pageY: 60 }] } }),
      { x: 50, y: 60 },
    );
    assert.deepEqual(
      eventPoint({ nativeEvent: { touches: [], changedTouches: [{ pageX: 70, pageY: 80 }] } }),
      { x: 70, y: 80 },
    );
    assert.equal(eventPoint({ nativeEvent: {} }), null);
  });

  test("holding past DRAG_HOLD_MS starts the drag, tracks moves, and commits on release", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const events: string[] = [];
    const drag = createLongPressDrag({
      onBegin: (key, x, y) => {
        events.push(`begin:${key}:${x},${y}`);
        return true;
      },
      onMove: (x, y) => events.push(`move:${x},${y}`),
      onEnd: (commit) => events.push(`end:${commit}`),
    });

    // Duplicate start events from pointer + touch + responder capture arm only once.
    drag.arm("inbox|open|0", 10, 20);
    drag.arm("inbox|open|0", 99, 99);
    assert.equal(drag.isDragging, false);

    // Small drift within DRAG_SLOP_PX keeps the hold armed and updates the start point.
    drag.move({ nativeEvent: { pageX: 10 + DRAG_SLOP_PX, pageY: 20 - DRAG_SLOP_PX } });
    t.mock.timers.tick(DRAG_HOLD_MS);
    assert.equal(drag.isDragging, true);
    assert.deepEqual(events, [`begin:inbox|open|0:${10 + DRAG_SLOP_PX},${20 - DRAG_SLOP_PX}`]);

    // Subsequent moves (including DOM TouchEvents) forward to onMove.
    drag.move({ nativeEvent: { touches: [{ pageX: 30, pageY: 140 }] } });
    assert.deepEqual(events, [
      `begin:inbox|open|0:${10 + DRAG_SLOP_PX},${20 - DRAG_SLOP_PX}`,
      "move:30,140",
    ]);

    drag.end(true);
    assert.equal(drag.isDragging, false);
    assert.deepEqual(events, [
      `begin:inbox|open|0:${10 + DRAG_SLOP_PX},${20 - DRAG_SLOP_PX}`,
      "move:30,140",
      "end:true",
    ]);
    drag.dispose();
  });

  test("moving past DRAG_SLOP_PX before DRAG_HOLD_MS disarms so scrolling never starts a drag", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let began = false;
    const drag = createLongPressDrag({
      onBegin: () => {
        began = true;
        return true;
      },
      onMove: () => {},
      onEnd: () => {},
    });

    drag.arm("inbox|open|0", 100, 100);
    drag.move({ nativeEvent: { pageX: 100, pageY: 100 + DRAG_SLOP_PX + 1 } });
    t.mock.timers.tick(DRAG_HOLD_MS * 2);
    assert.equal(began, false);
    assert.equal(drag.isDragging, false);
    assert.equal(drag.shouldIgnorePress(), false);
    drag.dispose();
  });

  test("short taps do not start a drag and shouldIgnorePress cancels any pending hold", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let began = false;
    const drag = createLongPressDrag({
      onBegin: () => {
        began = true;
        return true;
      },
      onMove: () => {},
      onEnd: () => {},
    });

    // If a child Pressable fires onPress before pointerup (or unmounts on tap),
    // shouldIgnorePress() returns false and cancels the pending hold timer.
    drag.arm("inbox|open|0", 10, 20);
    t.mock.timers.tick(DRAG_HOLD_MS - 50);
    assert.equal(drag.shouldIgnorePress(), false);
    t.mock.timers.tick(DRAG_HOLD_MS);
    assert.equal(began, false);
    assert.equal(drag.isDragging, false);
    drag.dispose();
  });

  test("shouldIgnorePress stays true across release to block trailing clicks, then resets", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const drag = createLongPressDrag({
      onBegin: () => true,
      onMove: () => {},
      onEnd: () => {},
    });

    drag.arm("inbox|open|0", 10, 20);
    t.mock.timers.tick(DRAG_HOLD_MS);
    // pointerup runs end(true) before the browser synthesizes click -> onPress.
    drag.end(true);
    assert.equal(drag.shouldIgnorePress(), true);

    t.mock.timers.tick(DRAG_SUPPRESS_PRESS_MS);
    assert.equal(drag.shouldIgnorePress(), false);

    // Starting a new press before the suppression window elapses also resets it immediately.
    drag.arm("inbox|open|0", 10, 20);
    t.mock.timers.tick(DRAG_HOLD_MS);
    drag.end(false);
    assert.equal(drag.shouldIgnorePress(), true);
    drag.arm("inbox|open|1", 10, 50);
    assert.equal(drag.shouldIgnorePress(), false);
    drag.dispose();
  });

  test("disarmZone cancels a pending hold for that zone but never aborts an active drag", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const events: string[] = [];
    const drag = createLongPressDrag({
      onBegin: (key) => {
        events.push(`begin:${key}`);
        return true;
      },
      onMove: (x, y) => events.push(`move:${x},${y}`),
      onEnd: (commit) => events.push(`end:${commit}`),
    });

    // Unmounting before DRAG_HOLD_MS cancels that zone's pending hold.
    drag.arm("inbox|open|0", 10, 20);
    drag.disarmZone("inbox|open|1"); // different zone: ignored
    drag.disarmZone("inbox|open|0"); // armed zone: disarmed
    t.mock.timers.tick(DRAG_HOLD_MS);
    assert.equal(drag.isDragging, false);
    assert.deepEqual(events, []);

    // Once dragging, a zone re-registering on re-render must not abort the drag.
    drag.arm("inbox|open|0", 10, 20);
    t.mock.timers.tick(DRAG_HOLD_MS);
    assert.equal(drag.isDragging, true);
    drag.disarmZone("inbox|open|0");
    assert.equal(drag.isDragging, true);
    drag.move({ nativeEvent: { pageX: 15, pageY: 80 } });
    drag.end(true);
    assert.deepEqual(events, ["begin:inbox|open|0", "move:15,80", "end:true"]);
    drag.dispose();
  });

  test("computeDropTarget resolves row top/bottom halves and section end zones", () => {
    const inbox = fileFor(null, false, false);
    const rects = [
      { kind: "end" as const, file: inbox, item: null, x: 0, y: 0, w: 300, h: 200 },
      { kind: "row" as const, file: inbox, item: inbox.items[0], x: 10, y: 20, w: 280, h: 40 },
      { kind: "row" as const, file: inbox, item: inbox.items[1], x: 10, y: 60, w: 280, h: 40 },
    ];
    // Top half of row 0 -> before index 0 (y = 20).
    assert.deepEqual(computeDropTarget(rects, 30), {
      file: inbox,
      toIndex: 0,
      x: 10,
      y: 20,
      w: 280,
    });
    // Bottom half of row 0 -> after index 0 (toIndex = 1, y = 60).
    assert.deepEqual(computeDropTarget(rects, 45), {
      file: inbox,
      toIndex: 1,
      x: 10,
      y: 60,
      w: 280,
    });
    // Inside the section outside any row -> append at end (toIndex = 2, y = 200).
    assert.deepEqual(computeDropTarget(rects, 150), {
      file: inbox,
      toIndex: 2,
      x: 0,
      y: 200,
      w: 300,
    });
    // Outside all zones -> null.
    assert.equal(computeDropTarget(rects, 250), null);
  });

  test("moveInData and pathFor handle inbox, homeProjectIds, reorders, and cross-file moves", () => {
    const data: TodoListData = {
      inbox: fileFor(null, false, false),
      projects: [fileFor(P, false, true)],
      homeProjectIds: ["home-proj"],
    };
    assert.equal(pathFor(data, null), data.inbox.path);
    assert.equal(pathFor(data, "home-proj"), data.inbox.path);
    assert.equal(pathFor(data, P), data.projects[0].path);
    assert.equal(pathFor(data, "unknown"), undefined);

    // Dropping an item onto its own spot or right after itself keeps data identity.
    assert.equal(
      moveInData(data, { projectId: null, index: 0, toProjectId: null, toIndex: 0 }),
      data,
    );
    assert.equal(
      moveInData(data, { projectId: null, index: 0, toProjectId: null, toIndex: 1 }),
      data,
    );
    // An out-of-range drop is clamped like the server's, so the last item stays put.
    assert.equal(
      moveInData(data, { projectId: null, index: 1, toProjectId: null, toIndex: 9 }),
      data,
    );

    // Reordering within inbox updates indices.
    const reordered = moveInData(data, {
      projectId: null,
      index: 0,
      toProjectId: "home-proj",
      toIndex: 2,
    })!;
    assert.deepEqual(
      reordered.inbox.items.map((item) => [item.index, item.text]),
      [
        [0, "t1"],
        [1, "t0"],
      ],
    );

    // Moving from project P into inbox updates both lists and reindexes.
    const movedToInbox = moveInData(data, {
      projectId: P,
      index: 1,
      toProjectId: null,
      toIndex: 1,
    })!;
    assert.deepEqual(
      movedToInbox.inbox.items.map((item) => [item.index, item.text, item.done]),
      [
        [0, "t0", false],
        [1, "t1", true],
        [2, "t1", false],
      ],
    );
    assert.deepEqual(
      movedToInbox.projects[0].items.map((item) => [item.index, item.text]),
      [[0, "t0"]],
    );
  });

  test("updateFile preserves query identity when an optimistic updater changes nothing", () => {
    const data: TodoListData = {
      inbox: fileFor(null, false),
      projects: [fileFor(P, false)],
      homeProjectIds: [],
    };
    assert.equal(updateFile(data, P, (items) => items.map((item) => item)), data);
    assert.equal(updateFile(data, P, (items) => items.filter(() => true)), data);
  });

  test("moveInData applies its optional stale-text guard before optimistic moves", () => {
    const data: TodoListData = {
      inbox: fileFor(null, false, false),
      projects: [fileFor(P, false, true)],
      homeProjectIds: [],
    };

    // Wrong text means the client cache no longer describes the row the user
    // acted on; like the server, the optimistic move must refuse to touch it.
    assert.equal(
      moveInData(data, { projectId: null, index: 0, text: "changed on disk", toProjectId: null, toIndex: 2 }),
      data,
    );
    assert.equal(
      moveInData(data, { projectId: P, index: 1, text: "changed on disk", toProjectId: null, toIndex: 1 }),
      data,
    );

    const reordered = moveInData(data, {
      projectId: null,
      index: 0,
      text: "t0",
      toProjectId: null,
      toIndex: 2,
    })!;
    assert.deepEqual(
      reordered.inbox.items.map((item) => item.text),
      ["t1", "t0"],
    );

    const moved = moveInData(data, {
      projectId: P,
      index: 1,
      text: "t1",
      toProjectId: null,
      toIndex: 1,
    })!;
    assert.deepEqual(
      moved.inbox.items.map((item) => item.text),
      ["t0", "t1", "t1"],
    );
  });
});

describe("paper row tap actions", () => {
  test("inline-editing rows open the paper card on single or double tap", () => {
    assert.equal(paperRowTapAction("inline", false), "open-card");
    assert.equal(paperRowTapAction("inline", true), "open-card");
  });

  test("external-editing rows ignore a single tap and use a double tap to open the editor", () => {
    assert.equal(paperRowTapAction("external", false), "none");
    assert.equal(paperRowTapAction("external", true), "open-external-editor");
  });
});

describe("double-tap detection", () => {
  test("two taps inside the window and slop complete a double tap", () => {
    const first = trackTap(null, { x: 100, y: 50, time: 1000 });
    assert.equal(first.double, false);
    assert.deepEqual(first.last, { x: 100, y: 50, time: 1000 });
    const second = trackTap(first, { x: 104, y: 48, time: 1200 });
    assert.equal(second.double, true);
    assert.equal(second.last, null);
  });

  test("duplicate pointer and touch events for one physical tap never count as a double tap", () => {
    const first = trackTap(null, { x: 100, y: 50, time: 1000 });
    // The twin event stream repeats the same tap a few milliseconds later.
    const dupe = trackTap(first, { x: 100, y: 50, time: 1000 + TAP_DEDUPE_MS - 10 });
    assert.equal(dupe.double, false);
    // A real second tap afterwards still completes the double tap.
    const second = trackTap(dupe, { x: 102, y: 51, time: 1250 });
    assert.equal(second.double, true);
    // The duplicated touch/pointer copy of that second tap must not open again.
    const secondDupe = trackTap(second, { x: 102, y: 51, time: 1260 });
    assert.equal(secondDupe.double, false);
    // Nor may that duplicate become the first half of another double tap.
    const third = trackTap(secondDupe, { x: 102, y: 51, time: 1500 });
    assert.equal(third.double, false);
  });

  test("taps outside the window or outside the slop are not double taps", () => {
    const slow = trackTap(trackTap(null, { x: 0, y: 0, time: 0 }), { x: 0, y: 0, time: 400 });
    assert.equal(slow.double, false);
    const apart = trackTap(trackTap(null, { x: 0, y: 0, time: 0 }), { x: 40, y: 0, time: 100 });
    assert.equal(apart.double, false);
    const backwards = trackTap(trackTap(null, { x: 0, y: 0, time: 1000 }), { x: 0, y: 0, time: 900 });
    assert.equal(backwards.double, false);
    // After a completed double tap the detector resets, so the next tap starts fresh.
    const first = trackTap(null, { x: 10, y: 10, time: 0 });
    const second = trackTap(first, { x: 10, y: 10, time: 100 });
    assert.equal(second.double, true);
    const third = trackTap(second, { x: 10, y: 10, time: 200 });
    assert.equal(third.double, false);
  });
});

describe("owned popover cleanup", () => {
  test("only the owning row can clear its floating popover", () => {
    const current = { owner: "new-row" };
    assert.equal(clearOwnedPopover(current, "old-row"), current);
    assert.equal(clearOwnedPopover(current, "new-row"), null);
    assert.equal(clearOwnedPopover(null, "old-row"), null);
  });
});

describe("floatingPopoverPosition", () => {
  const host = { w: 300, h: 500 };
  const size = { w: 100, h: 200 };
  test("opens below the anchor, clamped inside the host padding", () => {
    assert.deepEqual(floatingPopoverPosition({ anchor: { x: 40, y: 100 }, host, size }), {
      x: 36,
      y: 104,
    });
    // Near the left edge the pad wins over the anchor offset.
    assert.equal(floatingPopoverPosition({ anchor: { x: 2, y: 100 }, host, size }).x, 6);
    // Near the right edge the popover is clamped back inside: 300 - 100 - 6 = 194.
    assert.equal(floatingPopoverPosition({ anchor: { x: 299, y: 100 }, host, size }).x, 194);
  });
  test("flips above the anchor when the popover would overflow the bottom", () => {
    // 310 + 4 + 200 > 500 - 6, so it flips: 310 - 200 - 4 = 106.
    assert.equal(floatingPopoverPosition({ anchor: { x: 40, y: 310 }, host, size }).y, 106);
    // No flip when it still fits below: 240 + 4 + 200 <= 500 - 6.
    assert.equal(floatingPopoverPosition({ anchor: { x: 40, y: 240 }, host, size }).y, 244);
  });
  test("a popover taller than the host is pinned to the top padding", () => {
    assert.equal(
      floatingPopoverPosition({ anchor: { x: 40, y: 250 }, host, size: { w: 280, h: 600 } }).y,
      6,
    );
  });
});

describe("pointInsideRect", () => {
  const rect = { x: 10, y: 20, w: 100, h: 40 };
  test("contains interior and edge points and rejects outside points", () => {
    assert.equal(pointInsideRect({ x: 10, y: 20 }, rect), true);
    assert.equal(pointInsideRect({ x: 110, y: 60 }, rect), true);
    assert.equal(pointInsideRect({ x: 9, y: 20 }, rect), false);
    assert.equal(pointInsideRect({ x: 60, y: 61 }, rect), false);
  });
  test("pad slack expands the accepted area on every edge", () => {
    assert.equal(pointInsideRect({ x: 6, y: 60 }, rect, 4), true);
    assert.equal(pointInsideRect({ x: 5, y: 60 }, rect, 4), false);
    assert.equal(pointInsideRect({ x: 60, y: 64 }, rect, 4), true);
  });
});

describe("horizontal mouse scroll", () => {
  test("wheelDeltaToHorizontalPx scales pixel, line, and page modes and ignores horizontal-dominant wheels", () => {
    assert.equal(wheelDeltaToHorizontalPx({ deltaX: 0, deltaY: 40, deltaMode: 0 }, 500), 40);
    assert.equal(wheelDeltaToHorizontalPx({ deltaX: 0, deltaY: -3, deltaMode: 1 }, 500), -48);
    assert.equal(wheelDeltaToHorizontalPx({ deltaX: 0, deltaY: 1, deltaMode: 2 }, 420), 420);
    assert.equal(wheelDeltaToHorizontalPx({ deltaX: 0, deltaY: -1, deltaMode: 2 }, 0), -1);
    assert.equal(wheelDeltaToHorizontalPx({ deltaX: 20, deltaY: 10, deltaMode: 0 }, 500), null);
    assert.equal(wheelDeltaToHorizontalPx({ deltaX: 10, deltaY: 10, deltaMode: 0 }, 500), null);
    assert.equal(wheelDeltaToHorizontalPx({ deltaX: 0, deltaY: 0, deltaMode: 0 }, 500), null);
    assert.equal(
      wheelDeltaToHorizontalPx({ deltaX: 0, deltaY: 40, deltaMode: 0, ctrlKey: true }, 500),
      null,
    );
  });

  test("canConsumeHorizontalWheelDelta releases the wheel at the edge the delta pushes toward", () => {
    const strip = { scrollLeft: 0, scrollWidth: 800, clientWidth: 300 };
    // Room to the right: a downward wheel is consumed, an upward one falls through.
    assert.equal(canConsumeHorizontalWheelDelta(strip, 40), true);
    assert.equal(canConsumeHorizontalWheelDelta(strip, -40), false);
    // Pinned at the right edge: downward wheels must fall through to page scrolling.
    assert.equal(canConsumeHorizontalWheelDelta({ ...strip, scrollLeft: 500 }, 40), false);
    assert.equal(canConsumeHorizontalWheelDelta({ ...strip, scrollLeft: 500 }, -40), true);
    // Sub-pixel rest positions inside the 1px tolerance count as pinned.
    assert.equal(canConsumeHorizontalWheelDelta({ ...strip, scrollLeft: 499.5 }, 40), false);
    assert.equal(canConsumeHorizontalWheelDelta({ ...strip, scrollLeft: 0.5 }, -40), false);
    // No overflow or no delta means nothing to consume either way.
    assert.equal(canConsumeHorizontalWheelDelta({ scrollLeft: 0, scrollWidth: 300, clientWidth: 300 }, 40), false);
    assert.equal(canConsumeHorizontalWheelDelta(strip, 0), false);
  });

  test("ignores non-overflowing scrollers and non-primary buttons without swallowing clicks", () => {
    let scrolled = 0;
    let scrollable = false;
    const drag = createHorizontalDragScroll({
      canScroll: () => scrollable,
      scrollBy: (dx) => {
        scrolled += dx;
      },
    });

    assert.equal(drag.down({ button: 0, clientX: 100 }), false);
    assert.equal(drag.move({ clientX: 150, buttons: 1 }), false);
    drag.up();
    assert.equal(scrolled, 0);
    assert.equal(drag.shouldSuppressClick(), false);

    scrollable = true;
    assert.equal(drag.down({ button: 2, clientX: 100 }), false);
    assert.equal(drag.move({ clientX: 150, buttons: 2 }), false);
    drag.up();
    assert.equal(scrolled, 0);
    assert.equal(drag.shouldSuppressClick(), false);
    drag.dispose();
  });

  test("reversing through the drag origin has no dead zone or jump and suppresses only one click", () => {
    const deltas: number[] = [];
    const drag = createHorizontalDragScroll({
      canScroll: () => true,
      scrollBy: (dx) => deltas.push(dx),
    });

    assert.equal(drag.down({ button: 0, clientX: 100 }), true);
    // Movement within slop neither scrolls nor suppresses clicks.
    assert.equal(drag.move({ clientX: 100 + HORIZONTAL_DRAG_SLOP_PX - 1, buttons: 1 }), false);
    assert.deepEqual(deltas, []);

    // Crossing slop scrolls by the full accumulated delta, then tracks 1:1
    // even when reversing back through the starting clientX (100).
    assert.equal(drag.move({ clientX: 110, buttons: 1 }), true);
    assert.equal(drag.move({ clientX: 105, buttons: 1 }), true);
    assert.equal(drag.move({ clientX: 100, buttons: 1 }), true);
    assert.equal(drag.move({ clientX: 90, buttons: 1 }), true);
    assert.deepEqual(deltas, [-10, 5, 5, 10]);

    drag.up();
    assert.equal(drag.shouldSuppressClick(), true);
    // Consumed on the first click so a subsequent click passes through.
    assert.equal(drag.shouldSuppressClick(), false);
    drag.dispose();
  });

  test("ends drag when primary button was released off-window and clears stale click suppression", async () => {
    const deltas: number[] = [];
    const drag = createHorizontalDragScroll({
      canScroll: () => true,
      scrollBy: (dx) => deltas.push(dx),
    });

    drag.down({ button: 0, clientX: 100 });
    assert.equal(drag.move({ clientX: 120, buttons: 1 }), true);
    // Pointer returns with no buttons pressed (mouseup happened outside window).
    assert.equal(drag.move({ clientX: 160, buttons: 0 }), false);
    assert.equal(drag.move({ clientX: 200, buttons: 0 }), false);
    assert.deepEqual(deltas, [-20]);

    // Without a trailing click, suppression clears on the next tick.
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(drag.shouldSuppressClick(), false);
    drag.dispose();
  });
});

const read = () => readFileSync(FILE, "utf8");
const add = (text: string, projectId: string | null = P) =>
  server.addTodoHandler({ projectId, text }, ctx);
const toggle = (index: number, text: string) =>
  server.toggleTodoHandler({ projectId: P, index, text }, ctx);
const edit = (index: number, text: string, newText: string) =>
  server.editTodoHandler({ projectId: P, index, text, newText }, ctx);
const remove = (index: number, text: string) =>
  server.removeTodoHandler({ projectId: P, index, text }, ctx);
const setNote = (index: number, text: string, note: string) =>
  server.noteTodoHandler({ projectId: P, index, text, note }, ctx);
const link = (
  index: number,
  text: string,
  workspaceId: string | null,
  workspaceLabel?: string | null,
) => server.linkTodoHandler({ projectId: P, index, text, workspaceId, workspaceLabel }, ctx);
const move = (index: number, text: string, toIndex: number, from: string | null = P, to: string | null = P) =>
  server.moveTodoHandler({ projectId: from, index, text, toProjectId: to, toIndex }, ctx);
const itemsOf = async () => (await server.listTodosHandler({}, ctx)).projects[0].items;

beforeEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(ROOT);
  projects = [{ projectId: P, projectRootPath: ROOT, projectDisplayName: "P1" }];
  listDelays = [];
  projectListCalls = 0;
  workspaceEntries = [];
});

after(() => {
  rmSync(SANDBOX, { recursive: true, force: true });
});

describe("line endings", () => {
  test("toggle, remove and add keep CRLF", async () => {
    writeFileSync(FILE, "# T\r\n- [ ] alpha\r\n- [ ] beta\r\n");
    await toggle(1, "beta");
    assert.equal(read(), "# T\r\n- [ ] alpha\r\n- [x] beta\r\n");
    await remove(0, "alpha");
    assert.equal(read(), "# T\r\n- [x] beta\r\n");
    await add("gamma");
    assert.equal(read(), "# T\r\n- [x] beta\r\n- [ ] gamma\r\n");
  });

  test("mixed endings are preserved line by line", async () => {
    writeFileSync(FILE, "# h\n- [ ] a\r\n- [ ] b\n- [ ] c\r");
    await toggle(1, "b");
    assert.equal(read(), "# h\n- [ ] a\r\n- [x] b\n- [ ] c\r");
    await remove(0, "a");
    await add("d");
    assert.equal(read(), "# h\n- [x] b\n- [ ] c\r- [ ] d\r");
  });

  test("a file ending in a lone CR keeps every item parseable", async () => {
    writeFileSync(FILE, "- [ ] a\r");
    await add("b");
    assert.deepEqual((await itemsOf()).map((item) => item.text), ["a", "b"]);
  });

  test("add to an unterminated file inserts a separator", async () => {
    writeFileSync(FILE, "- [ ] a");
    await add("b");
    assert.equal(read(), "- [ ] a\n- [ ] b\n");
  });

  test("appends use the dominant line ending, not the first one", async () => {
    writeFileSync(FILE, "# h\n- [ ] a\r\n- [ ] b\r\n- [ ] c");
    await add("d");
    assert.equal(read(), "# h\n- [ ] a\r\n- [ ] b\r\n- [ ] c\r\n- [ ] d\r\n");
  });
});

describe("edit", () => {
  test("replaces the task text and keeps indent, marker, state and spacing", async () => {
    writeFileSync(FILE, "# T\n- [ ] alpha\n  * [X]   beta\n");
    await edit(1, "beta", "renamed");
    assert.equal(read(), "# T\n- [ ] alpha\n  * [X]   renamed\n");
    assert.deepEqual((await itemsOf()).map((item) => item.text), ["alpha", "renamed"]);
  });

  test("keeps CRLF and collapses embedded line breaks and Unicode separators", async () => {
    writeFileSync(FILE, "# T\r\n- [ ] alpha\r\n- [ ] beta\r\n");
    await edit(0, "alpha", "  one\r\ntwo\u2028three\u2029four  ");
    assert.equal(read(), "# T\r\n- [ ] one two three four\r\n- [ ] beta\r\n");
  });

  test("edit followed immediately by toggle or remove uses the updated text", async () => {
    writeFileSync(FILE, "- [ ] alpha\n- [ ] beta\n");
    await Promise.all([edit(0, "alpha", "alpha2"), toggle(0, "alpha2")]);
    assert.equal(read(), "- [x] alpha2\n- [ ] beta\n");
    await Promise.all([edit(1, "beta", "beta2"), remove(1, "beta2")]);
    assert.equal(read(), "- [x] alpha2\n");
  });

  test("stale or empty text is refused and a no-op edit does not touch the file", async () => {
    writeFileSync(FILE, "- [ ] a b\n");
    await assert.rejects(edit(0, "nope", "b"), /changed on disk/);
    await assert.rejects(edit(0, "a b", "  \r\n\u2028  "), /cannot be empty/);
    const before = statSync(FILE).ino;
    await edit(0, "a b", "a b");
    await edit(0, "a b", " a\nb ");
    assert.equal(statSync(FILE).ino, before);
    assert.equal(read(), "- [ ] a b\n");
  });

  test("edit never creates a missing file", async () => {
    await assert.rejects(edit(0, "a", "b"), /changed on disk/);
    assert.equal(existsSync(FILE), false);
  });
});

describe("note", () => {
  test("literal zero-width prefixes round-trip alongside escaped note shapes", async () => {
    writeFileSync(FILE, "- [ ] alpha\n- [ ] beta\n");
    await link(0, "alpha", "real-workspace", "Real workspace");
    const note = [
      "\u200Bplain",
      "\u200B\u200Bdouble",
      "\u200B",
      "- [ ] checkbox",
      "[fake](paseo:workspace:fake)",
      "\u200B- [ ] checkbox",
      "\u200B[fake](paseo:workspace:fake)",
    ].join("\n");
    await setNote(0, "alpha", note);
    const items = await itemsOf();
    assert.equal(items.length, 2);
    assert.equal(items[0].note, note);
    assert.equal(items[0].workspaceId, "real-workspace");
    const before = statSync(FILE).ino;
    await setNote(0, "alpha", note);
    assert.equal(statSync(FILE).ino, before);
    await setNote(0, "alpha", "");
    assert.equal((await itemsOf())[0].note, "");
  });

  test("notes are written indented under the task and read back", async () => {
    writeFileSync(FILE, "- [ ] alpha\n- [ ] beta\n");
    await setNote(0, "alpha", "first\nsecond");
    assert.equal(read(), "- [ ] alpha\n  first\n  second\n- [ ] beta\n");
    const items = await itemsOf();
    assert.equal(items[0].note, "first\nsecond");
    assert.equal(items[1].note, "");
  });

  test("replacing and clearing a note rewrites the indented block", async () => {
    writeFileSync(FILE, "- [ ] alpha\n  old\n- [ ] beta\n");
    await setNote(0, "alpha", "new");
    assert.equal(read(), "- [ ] alpha\n  new\n- [ ] beta\n");
    await setNote(0, "alpha", "");
    assert.equal(read(), "- [ ] alpha\n- [ ] beta\n");
  });

  test("note on a nested task indents one level deeper", async () => {
    writeFileSync(FILE, "- [ ] top\n  - [ ] nested\n");
    await setNote(1, "nested", "deep");
    assert.equal(read(), "- [ ] top\n  - [ ] nested\n    deep\n");
  });

  test("notes survive toggle and title edit; removing a task removes its note", async () => {
    writeFileSync(FILE, "- [ ] alpha\n  note\n- [ ] beta\n");
    await toggle(0, "alpha");
    await edit(0, "alpha", "alpha2");
    assert.equal(read(), "- [x] alpha2\n  note\n- [ ] beta\n");
    await remove(0, "alpha2");
    assert.equal(read(), "- [ ] beta\n");
  });

  test("a checkbox-shaped note line stays a note and never becomes a task", async () => {
    writeFileSync(FILE, "- [ ] alpha\n- [ ] beta\n");
    await setNote(0, "alpha", "- [ ] check CI");
    const items = await itemsOf();
    assert.equal(items.length, 2);
    assert.equal(items[0].note, "- [ ] check CI");
    assert.equal(items[1].note, "");
    // The note is still reachable and replaceable; clearing removes the line.
    await setNote(0, "alpha", "plain");
    assert.equal((await itemsOf())[0].note, "plain");
    await setNote(0, "alpha", "");
    assert.equal(read(), "- [ ] alpha\n- [ ] beta\n");
  });

  test("a multi-line note mixing checkbox and plain lines stays one note", async () => {
    writeFileSync(FILE, "- [ ] alpha\n- [ ] beta\n");
    await setNote(0, "alpha", "- [ ] check CI\nplain line\n- [x] done thing");
    const items = await itemsOf();
    assert.equal(items.length, 2);
    assert.equal(items[0].note, "- [ ] check CI\nplain line\n- [x] done thing");
    assert.equal(items[1].text, "beta");
  });

  test("note on the last task of a file without a trailing newline", async () => {
    writeFileSync(FILE, "- [ ] alpha");
    await setNote(0, "alpha", "tail note");
    assert.equal(read(), "- [ ] alpha\n  tail note\n");
    assert.equal((await itemsOf())[0].note, "tail note");
  });

  test("note on a CRLF file keeps CRLF", async () => {
    writeFileSync(FILE, "- [ ] alpha\r\n- [ ] beta\r\n");
    await setNote(0, "alpha", "first\r\nsecond");
    assert.equal(read(), "- [ ] alpha\r\n  first\r\n  second\r\n- [ ] beta\r\n");
    assert.equal((await itemsOf())[0].note, "first\nsecond");
  });

  test("stale text is refused and a no-op does not touch the file", async () => {
    writeFileSync(FILE, "- [ ] a\n  same\n");
    await assert.rejects(setNote(0, "nope", "x"), /changed on disk/);
    const before = statSync(FILE).ino;
    await setNote(0, "a", "same\n");
    assert.equal(statSync(FILE).ino, before);
  });
});

describe("whitespace-only note lines", () => {
  test("a whitespace-only line does not strand the indented lines below it", async () => {
    writeFileSync(FILE, "- [ ] a\n   \n  ghost\n- [ ] b\n");
    // The blank-ish line and the line under it belong to a's note block.
    assert.equal((await itemsOf())[0].note, "ghost");
    await remove(0, "a");
    assert.equal(read(), "- [ ] b\n");
  });

  test("setting a note rewrites whitespace-only lines in the block", async () => {
    writeFileSync(FILE, "- [ ] a\n  first\n   \n  second\n- [ ] b\n");
    assert.equal((await itemsOf())[0].note, "first\nsecond");
    await setNote(0, "a", "new");
    assert.equal(read(), "- [ ] a\n  new\n- [ ] b\n");
  });
});

describe("stale-index guard", () => {
  test("mismatched text is rejected and the file is untouched", async () => {
    writeFileSync(FILE, "- [ ] a\n");
    await assert.rejects(toggle(0, "nope"), /changed on disk/);
    await assert.rejects(remove(0, "nope"), /changed on disk/);
    assert.equal(read(), "- [ ] a\n");
  });

  test("out-of-range index is rejected", async () => {
    writeFileSync(FILE, "- [ ] a\n");
    await assert.rejects(toggle(5, "a"), /changed on disk/);
  });

  test("toggle/remove never create a missing file", async () => {
    await assert.rejects(toggle(0, "a"), /changed on disk/);
    await assert.rejects(remove(0, "a"), /changed on disk/);
    assert.equal(existsSync(FILE), false);
  });
});

describe("serialization", () => {
  test("concurrent adds and toggles are all applied", async () => {
    await Promise.all(Array.from({ length: 8 }, (_, i) => add(`t${i}`)));
    assert.equal((await itemsOf()).length, 8);
    await Promise.all(Array.from({ length: 8 }, (_, i) => toggle(i, `t${i}`)));
    assert.equal((await itemsOf()).filter((item) => item.done).length, 8);
  });

  test("slow project lookup does not reorder writes", async () => {
    writeFileSync(FILE, "- [ ] a\n- [ ] b\n");
    listDelays = [30, 0];
    await Promise.all([remove(0, "a"), remove(0, "b")]);
    assert.equal(read(), "");
  });

  test("two projects aliasing one file do not lose writes", async () => {
    const alias = join(SANDBOX, "alias");
    rmSync(alias, { force: true });
    symlinkSync(ROOT, alias);
    projects.push({ projectId: "p2", projectRootPath: alias, projectDisplayName: "P2" });
    await Promise.all(
      Array.from({ length: 10 }, (_, i) => add(`t${i}`, i % 2 ? "p2" : P)),
    );
    assert.equal(read().trim().split("\n").length, 10);
    rmSync(alias);
  });

  test("readers never observe a partial file", async () => {
    writeFileSync(FILE, Array.from({ length: 300 }, (_, i) => `- [ ] task-${i}\n`).join(""));
    let short: number | null = null;
    const poll = (async () => {
      for (let i = 0; i < 300 && short === null; i++) {
        const count = (await itemsOf()).length;
        if (count !== 300) short = count;
        await new Promise((done) => setImmediate(done));
      }
    })();
    await Promise.all([
      poll,
      ...Array.from({ length: 40 }, (_, i) => toggle(i, `task-${i}`)),
    ]);
    assert.equal(short, null);
  });
});

describe("atomic write", () => {
  test("a symlinked TODO.md stays a link and its target is updated", async () => {
    const real = join(SANDBOX, "real-todo.md");
    writeFileSync(real, "- [ ] a\n");
    symlinkSync(real, FILE);
    await toggle(0, "a");
    assert.equal(lstatSync(FILE).isSymbolicLink(), true);
    assert.equal(readFileSync(real, "utf8"), "- [x] a\n");
    rmSync(real);
  });

  test("a dangling symlink creates its target", async () => {
    const real = join(SANDBOX, "dangling-todo.md");
    rmSync(real, { force: true });
    symlinkSync(real, FILE);
    await add("first");
    assert.equal(lstatSync(FILE).isSymbolicLink(), true);
    assert.equal(readFileSync(real, "utf8"), "- [ ] first\n");
    rmSync(real);
  });

  test("a cyclic symlink is rejected instead of being replaced", async () => {
    const loop = join(SANDBOX, "cyclic-todo.md");
    rmSync(loop, { force: true });
    symlinkSync(loop, loop);
    await assert.rejects(
      server.writeText(loop, "- [ ] first\n"),
      (error: unknown) => (error as { code?: string }).code === "ELOOP",
    );
    assert.equal(lstatSync(loop).isSymbolicLink(), true);
    rmSync(loop);
  });

  test("permission bits survive umask", async () => {
    writeFileSync(FILE, "- [ ] a\n");
    chmodSync(FILE, 0o664);
    await toggle(0, "a");
    assert.equal(statSync(FILE).mode & 0o777, 0o664);
  });

  // root ignores directory permissions, so the fallback is never reached.
  test("falls back to in-place write when the directory is read-only", {
    skip: process.getuid?.() === 0,
  }, async () => {
    writeFileSync(FILE, "- [ ] a\n");
    chmodSync(ROOT, 0o555);
    try {
      await toggle(0, "a");
    } finally {
      chmodSync(ROOT, 0o755);
    }
    assert.equal(read(), "- [x] a\n");
  });

  test("no temp files are left behind", async () => {
    writeFileSync(FILE, "- [ ] a\n");
    await toggle(0, "a");
    await add("b");
    assert.deepEqual(readdirSync(ROOT), ["TODO.md"]);
  });
});

describe("move within a file", () => {
  test("reorders items and keeps text, state, notes and line endings", async () => {
    writeFileSync(FILE, "# T\r\n- [ ] a\r\n  note a\r\n- [x] b\r\n- [ ] c\r\n");
    await move(0, "a", 2); // insert before the item at pre-move index 2 ("c")
    assert.equal(read(), "# T\r\n- [x] b\r\n- [ ] a\r\n  note a\r\n- [ ] c\r\n");
  });

  test("moves up, down, to the top and to the end", async () => {
    writeFileSync(FILE, "- [ ] a\n- [ ] b\n- [ ] c\n");
    await move(2, "c", 0);
    assert.equal(read(), "- [ ] c\n- [ ] a\n- [ ] b\n");
    await move(0, "c", 3);
    assert.equal(read(), "- [ ] a\n- [ ] b\n- [ ] c\n");
  });

  test("moving onto itself is a no-op that does not touch the file", async () => {
    writeFileSync(FILE, "- [ ] a\n- [ ] b\n");
    const before = statSync(FILE).ino;
    await move(1, "b", 1); // same spot
    await move(1, "b", 2); // right after itself
    assert.equal(statSync(FILE).ino, before);
    assert.equal(read(), "- [ ] a\n- [ ] b\n");
  });

  test("a toIndex past the end appends at the end", async () => {
    writeFileSync(FILE, "- [ ] a\n- [ ] b\n");
    await move(0, "a", 99);
    assert.equal(read(), "- [ ] b\n- [ ] a\n");
  });

  test("an unterminated last line moved into the middle does not glue lines", async () => {
    writeFileSync(FILE, "- [ ] a\n- [ ] b");
    await move(1, "b", 0);
    assert.equal(read(), "- [ ] b\n- [ ] a\n");
  });

  test("appending after an unterminated last line still separates the tasks", async () => {
    writeFileSync(FILE, "- [ ] a\n- [ ] b");
    await move(0, "a", 2);
    assert.equal(read(), "- [ ] b\n- [ ] a\n");
  });

  test("stale text is refused and the file is untouched", async () => {
    writeFileSync(FILE, "- [ ] a\n- [ ] b\n");
    await assert.rejects(move(0, "nope", 1), /changed on disk/);
    assert.equal(read(), "- [ ] a\n- [ ] b\n");
  });

  test("inserts before the first checkbox, after heading lines", async () => {
    writeFileSync(FILE, "# T\n\n- [ ] a\n- [ ] b\n");
    await move(1, "b", 0);
    assert.equal(read(), "# T\n\n- [ ] b\n- [ ] a\n");
  });
});

describe("move between files", () => {
  const ROOT2 = join(SANDBOX, "project2");
  const FILE2 = join(ROOT2, "TODO.md");
  const read2 = () => readFileSync(FILE2, "utf8");

  const twoProjects = () => {
    rmSync(ROOT2, { recursive: true, force: true });
    mkdirSync(ROOT2, { recursive: true });
    projects = [
      { projectId: P, projectRootPath: ROOT, projectDisplayName: "P1" },
      { projectId: "p2", projectRootPath: ROOT2, projectDisplayName: "P2" },
    ];
  };

  test("moves the task with its note and done state into the other file", async () => {
    twoProjects();
    writeFileSync(FILE, "- [ ] a\n- [x] b\n  keep me\n- [ ] c\n");
    writeFileSync(FILE2, "- [ ] z\n");
    await move(1, "b", 1, P, "p2");
    assert.equal(read(), "- [ ] a\n- [ ] c\n");
    assert.equal(read2(), "- [ ] z\n- [x] b\n  keep me\n");
  });

  test("the moved block adopts the destination's line endings", async () => {
    twoProjects();
    writeFileSync(FILE, "- [ ] a\r\n  note\r\n- [ ] b\r\n");
    writeFileSync(FILE2, "- [ ] z\n- [ ] y\n");
    await move(0, "a", 1, P, "p2");
    assert.equal(read(), "- [ ] b\r\n");
    assert.equal(read2(), "- [ ] z\n- [ ] a\n  note\n- [ ] y\n");
  });

  test("resolving both move endpoints uses one project lookup", async () => {
    twoProjects();
    writeFileSync(FILE, "- [ ] a\n");
    writeFileSync(FILE2, "- [ ] z\n");
    await move(0, "a", 0, P, "p2");
    assert.equal(projectListCalls, 1);
  });

  test("creates the destination TODO.md when missing", async () => {
    twoProjects();
    writeFileSync(FILE, "- [ ] a\n- [ ] b\n");
    await move(0, "a", 0, P, "p2");
    assert.equal(read(), "- [ ] b\n");
    assert.equal(read2(), "- [ ] a\n");
  });

  test("appending to the inbox file works", async () => {
    const inboxFile = join(HOME, "TODO.md");
    writeFileSync(FILE, "- [ ] a\n- [ ] b\n");
    rmSync(inboxFile, { force: true });
    await move(1, "b", 5, P, null);
    assert.equal(read(), "- [ ] a\n");
    assert.equal(readFileSync(inboxFile, "utf8"), "- [ ] b\n");
    rmSync(inboxFile, { force: true });
  });

  test("stale text writes neither file", async () => {
    twoProjects();
    writeFileSync(FILE, "- [ ] a\n");
    writeFileSync(FILE2, "- [ ] z\n");
    await assert.rejects(move(0, "nope", 0, P, "p2"), /changed on disk/);
    assert.equal(read(), "- [ ] a\n");
    assert.equal(read2(), "- [ ] z\n");
  });

  test("two project ids pointing at one file reorder inside it", async () => {
    const alias = join(SANDBOX, "alias");
    rmSync(alias, { force: true });
    symlinkSync(ROOT, alias);
    projects.push({ projectId: "p2", projectRootPath: alias, projectDisplayName: "P2" });
    writeFileSync(FILE, "- [ ] a\n- [ ] b\n");
    await move(0, "a", 2, P, "p2");
    assert.equal(read(), "- [ ] b\n- [ ] a\n");
    rmSync(alias);
  });
});

describe("add", () => {
  test("adding to a project without TODO.md creates the file", async () => {
    assert.equal(existsSync(FILE), false);
    await add("first");
    assert.equal(read(), "- [ ] first\n");
  });

  test("embedded newlines are collapsed into one task", async () => {
    await add("one\r\n- [ ] two\nthree");
    assert.equal(read(), "- [ ] one - [ ] two three\n");
    assert.equal((await itemsOf()).length, 1);
  });

  test("Unicode line and paragraph separators are collapsed too", async () => {
    await add("one\u2028two\u2029three");
    assert.equal(read(), "- [ ] one two three\n");
    assert.deepEqual((await itemsOf()).map((item) => item.text), ["one two three"]);
  });
});

describe("list", () => {
  test("projects without TODO.md are listed with empty items", async () => {
    const other = join(SANDBOX, "other");
    mkdirSync(other, { recursive: true });
    projects = [
      { projectId: P, projectRootPath: ROOT, projectDisplayName: "P1" },
      { projectId: "p2", projectRootPath: other, projectDisplayName: "P2" },
    ];
    writeFileSync(FILE, "- [ ] a\n");
    workspaceEntries = [{ id: "w2", projectId: "p2" }];
    const list = await server.listTodosHandler({}, ctx);
    assert.equal(list.projects.length, 2);
    const missing = list.projects.find((file) => file.projectId === "p2");
    assert.ok(missing);
    assert.deepEqual(missing.items, []);
    assert.equal(missing.path, join(other, "TODO.md"));
    assert.equal(missing.workspaceId, "w2");
    rmSync(other, { recursive: true, force: true });
  });

  test("a TODO.md that cannot be read errors only that file", async () => {
    mkdirSync(FILE); // A directory, so readFile fails with EISDIR.
    const list = await server.listTodosHandler({}, ctx);
    assert.equal(list.projects.length, 1);
    assert.deepEqual(list.projects[0].items, []);
    assert.match(list.projects[0].error ?? "", /EISDIR|directory/i);
    assert.deepEqual(list.inbox.items, []);
    assert.equal(list.inbox.error, undefined);
  });

  test("a cyclic TODO.md symlink errors only that file", async () => {
    symlinkSync(FILE, FILE);
    writeFileSync(join(HOME, "TODO.md"), "- [ ] inbox\n");
    const list = await server.listTodosHandler({}, ctx);
    assert.equal(list.projects.length, 1);
    assert.deepEqual(list.projects[0].items, []);
    assert.ok(list.projects[0].error);
    assert.equal(list.inbox.items.length, 1);
    assert.equal(list.inbox.error, undefined);
    rmSync(join(HOME, "TODO.md"), { force: true });
  });
});

describe("canonical file identity", () => {
  for (const kind of ["directory", "file", "inbox"] as const) {
    test(`${kind} aliases keep display paths while sharing edits, moves, and reminders`, async () => {
      const alias = mkdtempSync(join(SANDBOX, "identity-"));
      let aliasRoot = alias;
      let sourceProjectId: string | null = P;
      let sourcePath = FILE;
      if (kind === "directory") {
        aliasRoot = join(alias, "project-link");
        symlinkSync(ROOT, aliasRoot);
      } else if (kind === "file") {
        symlinkSync(FILE, join(aliasRoot, "TODO.md"));
      } else {
        sourceProjectId = null;
        sourcePath = join(HOME, "TODO.md");
        symlinkSync(sourcePath, join(aliasRoot, "TODO.md"));
      }
      projects.push({ projectId: "alias", projectRootPath: aliasRoot, projectDisplayName: "Alias" });
      writeFileSync(sourcePath, "- [ ] first !2026-12-05 09:00\n- [ ] second\n");
      const data = await server.listTodosHandler({}, ctx);
      const source = sourceProjectId === null ? data.inbox : data.projects.find((file) => file.projectId === P)!;
      const aliased = data.projects.find((file) => file.projectId === "alias")!;
      assert.equal(source.path, sourcePath);
      assert.equal(aliased.path, join(aliasRoot, "TODO.md"));
      assert.notEqual(source.path, aliased.path);
      assert.equal(source.canonicalPath, realpathSync(sourcePath));
      assert.equal(aliased.canonicalPath, source.canonicalPath);
      assert.equal(pathFor(data, "alias"), source.canonicalPath);

      const updated = updateFile(data, "alias", (items) =>
        items.map((item) => item.index === 0 ? { ...item, done: true } : item),
      )!;
      const changed = [updated.inbox, ...updated.projects].filter((file) => file.canonicalPath === source.canonicalPath);
      assert.equal(changed.length, 2);
      assert.ok(changed.every((file) => file.items[0].done));
      assert.equal(collectScheduledTodos([source, aliased]).length, 1);

      assert.equal(moveInData(data, {
        projectId: sourceProjectId, index: 1, toProjectId: "alias", toIndex: 99,
      }), data);
      const optimistic = moveInData(data, {
        projectId: sourceProjectId, index: 0, toProjectId: "alias", toIndex: 2,
      })!;
      await move(0, source.items[0].text, 2, sourceProjectId, "alias");
      const actual = await server.listTodosHandler({}, ctx);
      assert.deepEqual(optimistic, actual);
    });
  }

  test("cross-file moves update aliases at both ends exactly once", async () => {
    const parent = mkdtempSync(join(SANDBOX, "cross-identity-"));
    const sourceAlias = join(parent, "source-alias");
    const destination = join(parent, "destination");
    const destinationAlias = join(parent, "destination-alias");
    mkdirSync(destination);
    symlinkSync(ROOT, sourceAlias);
    symlinkSync(destination, destinationAlias);
    projects.push(
      { projectId: "source-alias", projectRootPath: sourceAlias, projectDisplayName: "Source alias" },
      { projectId: "destination", projectRootPath: destination, projectDisplayName: "Destination" },
      { projectId: "destination-alias", projectRootPath: destinationAlias, projectDisplayName: "Destination alias" },
    );
    writeFileSync(FILE, "- [ ] first\n  note\n  [Bound](paseo:workspace:bound)\n- [ ] second\n");
    writeFileSync(join(destination, "TODO.md"), "- [x] existing\n");
    const data = await server.listTodosHandler({}, ctx);
    const optimistic = moveInData(data, {
      projectId: "source-alias", index: 0, toProjectId: "destination-alias", toIndex: 99,
    });
    await move(0, "first", 99, "source-alias", "destination-alias");
    assert.deepEqual(optimistic, await server.listTodosHandler({}, ctx));
  });

  test("a missing file under a directory alias gets the same canonical identity", async () => {
    const parent = mkdtempSync(join(SANDBOX, "missing-identity-"));
    const alias = join(parent, "alias");
    symlinkSync(ROOT, alias);
    projects.push({ projectId: "alias", projectRootPath: alias, projectDisplayName: "Alias" });
    const data = await server.listTodosHandler({}, ctx);
    assert.equal(data.projects[0].canonicalPath, join(realpathSync(ROOT), "TODO.md"));
    assert.equal(data.projects[0].canonicalPath, data.projects[1].canonicalPath);
  });

  test("a dangling TODO.md symlink shares canonical identity with its missing target", async () => {
    const parent = mkdtempSync(join(SANDBOX, "dangling-identity-"));
    const targetRoot = join(parent, "target");
    const aliasRoot = join(parent, "alias");
    mkdirSync(targetRoot);
    mkdirSync(aliasRoot);
    const targetFile = join(targetRoot, "TODO.md");
    const aliasFile = join(aliasRoot, "TODO.md");
    symlinkSync(targetFile, aliasFile);
    projects.push(
      { projectId: "target", projectRootPath: targetRoot, projectDisplayName: "Target" },
      { projectId: "dangling-alias", projectRootPath: aliasRoot, projectDisplayName: "Dangling alias" },
    );

    const data = await server.listTodosHandler({}, ctx);
    const target = data.projects.find((file) => file.projectId === "target")!;
    const aliased = data.projects.find((file) => file.projectId === "dangling-alias")!;
    assert.equal(target.canonicalPath, join(realpathSync(targetRoot), "TODO.md"));
    assert.equal(aliased.canonicalPath, target.canonicalPath);

    await add("through the canonical target", "target");
    assert.equal(readFileSync(targetFile, "utf8"), "- [ ] through the canonical target\n");
    assert.equal(lstatSync(aliasFile).isSymbolicLink(), true);
  });
});

describe("path resolution", () => {
  test("inbox add writes to ~/TODO.md", async () => {
    rmSync(join(HOME, "TODO.md"), { force: true });
    assert.equal(existsSync(join(HOME, "TODO.md")), false);
    await add("g", null);
    assert.equal(readFileSync(join(HOME, "TODO.md"), "utf8"), "- [ ] g\n");
  });

  test("a project rooted at ~ uses ~/TODO.md; ~/.paseo and empty roots are rejected", async () => {
    const inboxFile = join(HOME, "TODO.md");
    rmSync(inboxFile, { force: true });
    projects = [
      { projectId: "home", projectRootPath: `${HOME}/`, projectDisplayName: "Home" },
      { projectId: "paseo", projectRootPath: join(HOME, ".paseo"), projectDisplayName: "Paseo" },
      { projectId: "empty", projectRootPath: "", projectDisplayName: "Empty" },
    ];
    await assert.rejects(add("x", ""), /Project not found/);
    assert.equal(existsSync(inboxFile), false);
    await add("h", "home");
    assert.equal(readFileSync(inboxFile, "utf8"), "- [ ] h\n");
    await assert.rejects(add("x", "paseo"), /Project not found/);
    await assert.rejects(add("x", "empty"), /Project not found/);
    await assert.rejects(add("x", "missing"), /Project not found/);
    const list = await server.listTodosHandler({}, ctx);
    assert.equal(list.projects.length, 0);
    assert.deepEqual(list.inbox.items.map((item) => item.text), ["h"]);
  });

  test("a project rooted at a symlink to ~ uses ~/TODO.md and reports homeProjectIds", async () => {
    const inboxFile = join(HOME, "TODO.md");
    rmSync(inboxFile, { force: true });
    const link = join(SANDBOX, "home-link");
    rmSync(link, { force: true });
    symlinkSync(HOME, link);
    projects = [{ projectId: "h", projectRootPath: link, projectDisplayName: "Home" }];
    await add("via link", "h");
    assert.equal(readFileSync(inboxFile, "utf8"), "- [ ] via link\n");
    const list = await server.listTodosHandler({}, ctx);
    assert.deepEqual(list.projects, []);
    assert.deepEqual(list.homeProjectIds, ["h"]);
    rmSync(link);
  });
});

describe("workspace link", () => {
  test("links, re-links and unlinks a task as a Markdown link in its note block", async () => {
    writeFileSync(FILE, "- [ ] alpha\n- [ ] beta\n");
    await link(0, "alpha", "wks_1", "feat-auth");
    assert.equal(read(), "- [ ] alpha\n  [feat-auth](paseo:workspace:wks_1)\n- [ ] beta\n");
    let items = await itemsOf();
    assert.equal(items[0].workspaceId, "wks_1");
    assert.equal(items[0].workspaceLabel, "feat-auth");
    assert.equal(items[0].note, "");
    assert.equal(items[1].workspaceId, null);

    await link(0, "alpha", "wks_2", "feat-billing");
    assert.equal(read(), "- [ ] alpha\n  [feat-billing](paseo:workspace:wks_2)\n- [ ] beta\n");
    items = await itemsOf();
    assert.equal(items[0].workspaceId, "wks_2");
    assert.equal(items[0].workspaceLabel, "feat-billing");

    await link(0, "alpha", null);
    assert.equal(read(), "- [ ] alpha\n- [ ] beta\n");
    items = await itemsOf();
    assert.equal(items[0].workspaceId, null);
    assert.equal(items[0].workspaceLabel, null);
  });

  test("coexists with notes: linking keeps the note, and editing or clearing the note keeps the link", async () => {
    writeFileSync(FILE, "- [ ] alpha\n  first line\n  second line\n");
    await link(0, "alpha", "wks_1", "my-ws");
    assert.equal(
      read(),
      "- [ ] alpha\n  [my-ws](paseo:workspace:wks_1)\n  first line\n  second line\n",
    );
    let item = (await itemsOf())[0];
    assert.equal(item.workspaceId, "wks_1");
    assert.equal(item.workspaceLabel, "my-ws");
    assert.equal(item.note, "first line\nsecond line");

    await setNote(0, "alpha", "updated note");
    assert.equal(read(), "- [ ] alpha\n  [my-ws](paseo:workspace:wks_1)\n  updated note\n");
    item = (await itemsOf())[0];
    assert.equal(item.workspaceId, "wks_1");
    assert.equal(item.note, "updated note");

    // Clearing the note leaves the workspace binding intact.
    await setNote(0, "alpha", "");
    assert.equal(read(), "- [ ] alpha\n  [my-ws](paseo:workspace:wks_1)\n");
    item = (await itemsOf())[0];
    assert.equal(item.workspaceId, "wks_1");
    assert.equal(item.note, "");

    // Adding a note back puts it under the workspace link, and unlinking keeps the note.
    await setNote(0, "alpha", "kept note");
    await link(0, "alpha", null);
    assert.equal(read(), "- [ ] alpha\n  kept note\n");
    item = (await itemsOf())[0];
    assert.equal(item.workspaceId, null);
    assert.equal(item.note, "kept note");
  });

  test("a note line shaped like a workspace link stays a note and never binds the task", async () => {
    writeFileSync(FILE, "- [ ] alpha\n");
    await setNote(0, "alpha", "[fake](paseo:workspace:wks_999)");
    const item = (await itemsOf())[0];
    assert.equal(item.workspaceId, null);
    assert.equal(item.workspaceLabel, null);
    assert.equal(item.note, "[fake](paseo:workspace:wks_999)");
  });

  test("list refreshes the workspace label from active workspaces and falls back when archived", async () => {
    writeFileSync(FILE, "- [ ] alpha\n  [old-name](paseo:workspace:wks_1)\n");
    workspaceEntries = [{ id: "wks_1", projectId: P, name: "renamed-ws" }];
    let item = (await itemsOf())[0];
    assert.equal(item.workspaceId, "wks_1");
    assert.equal(item.workspaceLabel, "renamed-ws");

    // A custom title wins over the generated name, like the client's `title || name`.
    workspaceEntries = [{ id: "wks_1", projectId: P, name: "renamed-ws", title: "My board" }];
    item = (await itemsOf())[0];
    assert.equal(item.workspaceLabel, "My board");

    // Once archived or gone from active entries, the stored Markdown label is used.
    workspaceEntries = [];
    item = (await itemsOf())[0];
    assert.equal(item.workspaceId, "wks_1");
    assert.equal(item.workspaceLabel, "old-name");
  });

  test("survives toggle, edit and move across files, and is removed with the task", async () => {
    const ROOT2 = join(SANDBOX, "project2");
    mkdirSync(ROOT2, { recursive: true });
    projects.push({ projectId: "p2", projectRootPath: ROOT2, projectDisplayName: "P2" });
    writeFileSync(FILE, "- [ ] alpha\n");
    await link(0, "alpha", "wks_1", "worktree-a");
    await toggle(0, "alpha");
    await edit(0, "alpha", "alpha2");
    await move(0, "alpha2", 0, P, "p2");
    const list = await server.listTodosHandler({}, ctx);
    const p2Item = list.projects.find((file) => file.projectId === "p2")!.items[0];
    assert.equal(p2Item.text, "alpha2");
    assert.equal(p2Item.done, true);
    assert.equal(p2Item.workspaceId, "wks_1");
    assert.equal(p2Item.workspaceLabel, "worktree-a");
    rmSync(ROOT2, { recursive: true, force: true });
  });

  test("sanitizes brackets and line breaks in label, keeps CRLF, and ignores no-ops", async () => {
    writeFileSync(FILE, "- [ ] alpha\r\n");
    await link(0, "alpha", "wks_1", "[WIP]\r\nmy-branch");
    assert.equal(read(), "- [ ] alpha\r\n  [WIP my-branch](paseo:workspace:wks_1)\r\n");
    const before = statSync(FILE).ino;
    await link(0, "alpha", "wks_1", "[WIP] my-branch");
    assert.equal(statSync(FILE).ino, before);
    await link(0, "alpha", null);
    const afterUnlink = statSync(FILE).ino;
    await link(0, "alpha", null);
    assert.equal(statSync(FILE).ino, afterUnlink);
    await assert.rejects(link(0, "nope", "wks_1", "x"), /changed on disk/);
  });
});


describe("reminder token parsing", () => {
  test("parses datetime and date-only tokens, date-only fires at 09:00", () => {
    const withTime = parseReminder("write report !2026-12-05 09:30");
    assert.ok(withTime);
    assert.equal(withTime.token, "!2026-12-05 09:30");
    const due = new Date(withTime.dueAt);
    assert.equal(due.getFullYear(), 2026);
    assert.equal(due.getMonth(), 11);
    assert.equal(due.getDate(), 5);
    assert.equal(due.getHours(), 9);
    assert.equal(due.getMinutes(), 30);

    const dateOnly = parseReminder("write report !2026-12-05");
    assert.ok(dateOnly);
    assert.equal(new Date(dateOnly.dueAt).getHours(), 9);
    assert.equal(new Date(dateOnly.dueAt).getMinutes(), 0);
  });

  test("accepts T separator and mid-text placement, rejects non-word-boundary fakes", () => {
    assert.ok(parseReminder("task !2026-12-05T09:00"));
    assert.ok(parseReminder("!2026-12-05 leading token"));
    assert.equal(parseReminder("write!2026-12-05"), null);
    assert.equal(parseReminder("no token at all"), null);
    assert.equal(parseReminder("!2026-12-0"), null);
  });

  test("rejects impossible dates and malformed times, and skips invalid tokens to find later valid ones", () => {
    assert.equal(parseReminder("x !2026-02-30 09:00"), null);
    assert.equal(parseReminder("x !2026-13-01 09:00"), null);
    assert.equal(parseReminder("x !2026-12-05 24:00"), null);
    assert.equal(parseReminder("x !2026-12-05 09:60"), null);
    // Not a token: the trailing digit makes the minute three digits, or time is malformed.
    assert.equal(parseReminder("x !2026-12-05 09:001"), null);
    assert.equal(parseReminder("x !2026-12-05 123:45"), null);
    assert.equal(parseReminder("x !2026-12-05 9:x"), null);
    assert.equal(parseReminder("x !2026-12-05 09:00:00"), null);
    assert.equal(parseReminder("x !2026-12-05 09:00am"), null);
    assert.equal(parseReminder("x !2026-12-05  09:00"), null);
    // An invalid token earlier in the line must not hide a real reminder after it.
    const second = parseReminder("x !2026-02-30 09:00 real !2026-12-05 14:15");
    assert.ok(second);
    assert.equal(second.dueAt, localDueAt(2026, 12, 5, 14, 15));
  });

  test("stripReminder removes only valid tokens and preserves unrelated spacing and invalid tokens", () => {
    assert.equal(stripReminder("write report !2026-12-05 09:30"), "write report");
    assert.equal(stripReminder("!2026-12-05 leading"), "leading");
    assert.equal(stripReminder("a !2026-12-05 b !2027-01-01 10:00 c"), "a b c");
    assert.equal(stripReminder("a !2026-12-05 !2026-12-06 b"), "a b");
    assert.equal(stripReminder("!2026-12-05"), "");
    assert.equal(stripReminder("a  !2026-12-05  b"), "a b");
    assert.equal(stripReminder("plain  spaced   task"), "plain  spaced   task");
    assert.equal(stripReminder("keep !2026-02-30 09:00 text"), "keep !2026-02-30 09:00 text");
    assert.equal(
      stripReminder("keep !2026-02-30 09:00 and !2026-12-05 10:00"),
      "keep !2026-02-30 09:00 and",
    );
  });

  test("setTaskReminder appends, replaces, clears, and rounds sub-minute timestamps up", () => {
    const exact = localDueAt(2026, 12, 5, 9, 0);
    const bare = setTaskReminder("write report", exact);
    assert.equal(bare, `write report ${formatReminderToken(exact)}`);
    const replaced = setTaskReminder("write report !2020-01-01 08:00", exact);
    assert.equal(replaced, bare);
    assert.equal(setTaskReminder("write report !2020-01-01 08:00", null), "write report");
    // Sub-minute timestamps round up so a reminder never fires before requested.
    assert.equal(normalizeReminderDueAt(exact + 1), exact + 60_000);
    assert.equal(normalizeReminderDueAt(exact), exact);
    assert.equal(
      setTaskReminder("write report", exact + 15_000),
      "write report !2026-12-05 09:01",
    );
    const roundTrip = parseReminder(bare);
    assert.ok(roundTrip);
    assert.equal(roundTrip.dueAt, exact);
  });

  test("formatReminderLabel produces Things/Todoist-style relative labels", () => {
    // 2026-12-01 is Tuesday.
    const now = localDueAt(2026, 12, 1, 14, 0);
    assert.equal(formatReminderLabel(localDueAt(2026, 12, 1, 18, 0), now), "Today 18:00");
    assert.equal(formatReminderLabel(localDueAt(2026, 12, 2, 9, 0), now), "Tomorrow 09:00");
    assert.equal(formatReminderLabel(localDueAt(2026, 11, 30, 18, 30), now), "Yesterday 18:30");
    assert.equal(formatReminderLabel(localDueAt(2026, 12, 4, 15, 0), now), "Fri 15:00");
    assert.equal(formatReminderLabel(localDueAt(2026, 12, 15, 9, 0), now), "Dec 15 09:00");
    assert.equal(formatReminderLabel(localDueAt(2027, 1, 5, 9, 0), now), "Jan 5, 2027 09:00");
  });

  test("reminderUrgency buckets overdue, soon, and future", () => {
    const now = localDueAt(2026, 12, 5, 9, 0);
    assert.equal(reminderUrgency(now - 1, now), "overdue");
    assert.equal(reminderUrgency(now, now), "overdue");
    assert.equal(reminderUrgency(now + 60_000, now), "soon");
    assert.equal(reminderUrgency(now + 24 * 60 * 60 * 1000, now), "soon");
    assert.equal(reminderUrgency(now + 24 * 60 * 60 * 1000 + 1, now), "future");
  });
  test("replaceTaskTitle preserves reminder tokens and avoids rewriting on no-op edits", () => {
    // No-op edits must return the exact original string so date-only / leading / T tokens never re-arm.
    assert.equal(replaceTaskTitle("Pay rent !2026-12-05", "Pay rent"), "Pay rent !2026-12-05");
    assert.equal(
      replaceTaskTitle("!2026-12-05 09:00 Pay rent", "Pay rent"),
      "!2026-12-05 09:00 Pay rent",
    );
    assert.equal(
      replaceTaskTitle("Pay rent !2026-12-05T09:00", "Pay rent"),
      "Pay rent !2026-12-05T09:00",
    );
    // Changing the title keeps the existing token format intact.
    assert.equal(replaceTaskTitle("Pay rent !2026-12-05", "Pay Q4 rent"), "Pay Q4 rent !2026-12-05");
    // Typing a new valid reminder token replaces the preserved one.
    assert.equal(
      replaceTaskTitle("Pay rent !2026-12-05", "Pay rent !2026-12-06 14:00"),
      "Pay rent !2026-12-06 14:00",
    );
    // Empty input reverts; plain and token-only tasks edit normally.
    assert.equal(replaceTaskTitle("Pay rent !2026-12-05", "   "), "Pay rent !2026-12-05");
    assert.equal(replaceTaskTitle("Plain task", "Updated task"), "Updated task");
    assert.equal(replaceTaskTitle("!2026-12-05 09:00", "Named !2026-12-05 09:00"), "Named !2026-12-05 09:00");
  });
});

describe("reminder picker calendar and time helpers", () => {
  test("calendar grid builds Monday-first rows with accurate adjacent month padding", () => {
    // December 2026 starts on Tuesday (1 leading Monday from Nov 30) and has 31 days -> 35 cells.
    assert.equal(buildCalendarMonth(2026, 2).filter((c) => c.inMonth).length, 28);
    assert.equal(buildCalendarMonth(2028, 2).filter((c) => c.inMonth).length, 29);
    assert.equal(formatCalendarMonthTitle(2026, 12), "December 2026");
    assert.deepEqual(shiftCalendarMonth(2026, 12, 1), { year: 2027, month: 1 });
    assert.deepEqual(shiftCalendarMonth(2026, 1, -1), { year: 2025, month: 12 });

    const cells = buildCalendarMonth(2026, 12);
    assert.equal(cells.length, 35);
    assert.deepEqual(cells[0], { year: 2026, month: 11, day: 30, inMonth: false });
    assert.deepEqual(cells[1], { year: 2026, month: 12, day: 1, inMonth: true });
    assert.deepEqual(cells[31], { year: 2026, month: 12, day: 31, inMonth: true });
    assert.deepEqual(cells[34], { year: 2027, month: 1, day: 3, inMonth: false });
  });

  test("parseTimeInput and stepReminderTime handle flexible input and 15-minute stepping", () => {
    assert.deepEqual(parseTimeInput("14:30"), { hour: 14, minute: 30 });
    assert.deepEqual(parseTimeInput("9:05"), { hour: 9, minute: 5 });
    assert.deepEqual(parseTimeInput("1430"), { hour: 14, minute: 30 });
    assert.deepEqual(parseTimeInput("930"), { hour: 9, minute: 30 });
    assert.deepEqual(parseTimeInput("9"), { hour: 9, minute: 0 });
    assert.equal(parseTimeInput("24:00"), null);
    assert.equal(parseTimeInput("12:60"), null);
    assert.equal(parseTimeInput("nope"), null);
    assert.equal(formatTimeHHMM(9, 5), "09:05");

    assert.deepEqual(stepReminderTime(14, 7, 1), { hour: 14, minute: 15 });
    assert.deepEqual(stepReminderTime(14, 15, 1), { hour: 14, minute: 30 });
    assert.deepEqual(stepReminderTime(14, 7, -1), { hour: 14, minute: 0 });
    assert.deepEqual(stepReminderTime(0, 0, -1), { hour: 23, minute: 45 });
    assert.deepEqual(stepReminderTime(23, 45, 1), { hour: 0, minute: 0 });
  });

  test("defaultReminderTimeForDate avoids past times on today and resets to 09:00 for other dates", () => {
    const afternoon = localDueAt(2026, 12, 1, 14, 20);
    // Today after 09:00 bumps to next whole hour (15:00).
    assert.deepEqual(defaultReminderTimeForDate(2026, 12, 1, afternoon), { hour: 15, minute: 0 });
    // Today before 09:00 keeps 09:00.
    assert.deepEqual(defaultReminderTimeForDate(2026, 12, 1, localDueAt(2026, 12, 1, 8, 15)), {
      hour: 9,
      minute: 0,
    });
    // Late night caps at 23:59 on today, and still resets to 09:00 on future dates.
    const lateNight = localDueAt(2026, 12, 1, 23, 50);
    assert.deepEqual(defaultReminderTimeForDate(2026, 12, 1, lateNight), { hour: 23, minute: 59 });
    assert.deepEqual(defaultReminderTimeForDate(2026, 12, 2, lateNight), { hour: 9, minute: 0 });
  });

  test("reminderQuickPresets returns smart Things/Todoist shortcuts for time of day", () => {
    // Tuesday Dec 1, 2026 at 14:20:30 -> includes This evening (18:00), Tomorrow (Wed), Next week (Mon Dec 7).
    const afternoon = localDueAt(2026, 12, 1, 14, 20) + 30_000;
    const afternoonPresets = reminderQuickPresets(afternoon);
    assert.deepEqual(
      afternoonPresets.map((p) => p.id),
      ["in-1h", "tonight", "tomorrow", "next-week"],
    );
    assert.equal(afternoonPresets[0].dueAt, localDueAt(2026, 12, 1, 15, 21));
    assert.equal(afternoonPresets[1].dueAt, localDueAt(2026, 12, 1, 18, 0));
    assert.equal(afternoonPresets[2].dueAt, localDueAt(2026, 12, 2, 9, 0));
    assert.equal(afternoonPresets[3].dueAt, localDueAt(2026, 12, 7, 9, 0));

    // At 17:00..17:45 -> hides This evening because 18:00 would duplicate or precede In 1 hour.
    for (const [h, m] of [
      [17, 0],
      [17, 15],
      [17, 45],
    ] as const) {
      const presets = reminderQuickPresets(localDueAt(2026, 12, 1, h, m));
      assert.deepEqual(
        presets.map((p) => p.id),
        ["in-1h", "tomorrow", "next-week"],
      );
    }

    // Across every hour of the day, presets are strictly ascending with no duplicates.
    for (let h = 0; h < 24; h++) {
      const presets = reminderQuickPresets(localDueAt(2026, 12, 1, h, 0));
      for (let i = 1; i < presets.length; i++) {
        assert.ok(
          presets[i - 1].dueAt < presets[i].dueAt,
          `expected ascending presets at ${h}:00`,
        );
      }
    }

    // Sunday Dec 6, 2026 -> Tomorrow is Mon Dec 7; Next week jumps to Mon Dec 14 (no duplicate).
    const sundayPresets = reminderQuickPresets(localDueAt(2026, 12, 6, 10, 0));
    const sundayTomorrow = sundayPresets.find((p) => p.id === "tomorrow");
    const sundayNextWeek = sundayPresets.find((p) => p.id === "next-week");
    assert.equal(sundayTomorrow?.dueAt, localDueAt(2026, 12, 7, 9, 0));
    assert.equal(sundayNextWeek?.dueAt, localDueAt(2026, 12, 14, 9, 0));

    // Across every weekday, next-week always lands on a Monday 2..8 days ahead and after tomorrow.
    for (let day = 1; day <= 7; day++) {
      const now = localDueAt(2026, 12, day, 10, 0);
      const presets = reminderQuickPresets(now);
      const tomorrow = presets.find((p) => p.id === "tomorrow");
      const nextWeek = presets.find((p) => p.id === "next-week");
      assert.ok(tomorrow && nextWeek);
      assert.equal(new Date(nextWeek.dueAt).getDay(), 1);
      assert.ok(nextWeek.dueAt > tomorrow.dueAt);
      const diff = calendarDayDiff(nextWeek.dueAt, now);
      assert.ok(diff >= 2 && diff <= 8, `expected 2..8 days ahead, got ${diff}`);
    }
  });

  test("scheduled todos sort open reminders into overdue, today, and upcoming and deduplicate paths", () => {
    const now = localDueAt(2026, 12, 1, 14, 0);
    const inbox: TodoFile = {
      projectId: null,
      workspaceId: null,
      label: "Inbox",
      path: join(HOME, "TODO.md"),
      canonicalPath: join(HOME, "TODO.md"),
      items: [
        { index: 0, text: "late !2026-12-01 10:00", done: false, note: "", workspaceId: null, workspaceLabel: null },
        { index: 1, text: "done late !2026-12-01 08:00", done: true, note: "", workspaceId: null, workspaceLabel: null },
        { index: 2, text: "plain task", done: false, note: "", workspaceId: null, workspaceLabel: null },
      ],
    };
    const project: TodoFile = {
      projectId: P,
      workspaceId: null,
      label: "P1",
      path: join(ROOT, "TODO.md"),
      canonicalPath: join(ROOT, "TODO.md"),
      items: [
        { index: 0, text: "later today !2026-12-01 18:00", done: false, note: "", workspaceId: null, workspaceLabel: null },
        { index: 1, text: "next week !2026-12-07 09:00", done: false, note: "", workspaceId: null, workspaceLabel: null },
        { index: 2, text: "tomorrow !2026-12-02 09:00", done: false, note: "", workspaceId: null, workspaceLabel: null },
      ],
    };
    const grouped = bucketScheduledTodos(
      collectScheduledTodos([inbox, project, { ...project, projectId: "dup" }]),
      now,
    );
    assert.deepEqual(
      grouped.overdue.map((e) => e.item.text),
      ["late !2026-12-01 10:00"],
    );
    assert.deepEqual(
      grouped.today.map((e) => e.item.text),
      ["later today !2026-12-01 18:00"],
    );
    assert.deepEqual(
      grouped.upcoming.map((e) => e.item.text),
      ["tomorrow !2026-12-02 09:00", "next week !2026-12-07 09:00"],
    );
    assert.equal(calendarDayDiff(localDueAt(2026, 12, 2, 0, 5), localDueAt(2026, 12, 1, 23, 55)), 1);
  });
});

describe("reminder scanning", () => {
  const SCAN_HOME = mkdtempSync(join(SANDBOX, "scan-"));
  const scanStatePath = join(SCAN_HOME, "state", "reminders.json");
  const NOW = Date.parse("2026-12-05T09:00:00");

  const fileWith = (label: string, path: string, ...texts: string[]) => ({
    label,
    path,
    items: server.parseItems(texts.map((text) => `- [ ] ${text}`).join("\n") + "\n"),
  });

  test("stopping during file collection prevents notifications", async () => {
    const listed = deferred<{ projects: FakeProject[] }>();
    const statePath = join(SCAN_HOME, "stopped-before-send.json");
    writeFileSync(FILE, "- [ ] ping !2026-12-05 08:30\n");
    let calls = 0;
    const stop = reminders.startReminderScanner({
      paseo: { ...ctx.paseo, projects: { list: () => listed.promise } } as typeof ctx.paseo,
      notifications: { send: async () => { calls += 1; return { status: "sent", notificationId: "n" }; } },
      statePath,
      now: () => NOW,
    });
    const stopped = stop();
    listed.resolve({ projects });
    await stopped;
    assert.equal(calls, 0);
    assert.equal(existsSync(statePath), false);
    await stop();
  });

  test("stopping during a send persists its success but skips remaining reminders", { timeout: 5000 }, async () => {
    const started = deferred<void>();
    const release = deferred<void>();
    const statePath = join(SCAN_HOME, "stopped-during-send.json");
    writeFileSync(FILE, "- [ ] first !2026-12-05 08:30\n- [ ] second !2026-12-05 08:30\n");
    const sent: string[] = [];
    const stop = reminders.startReminderScanner({
      paseo: ctx.paseo,
      notifications: { send: async ({ title }) => {
        sent.push(title);
        started.resolve();
        await release.promise;
        return { status: "sent", notificationId: "n" };
      } },
      statePath,
      now: () => NOW,
    });
    try {
      await started.promise;
      const stopped = stop();
      release.resolve();
      await stopped;
      assert.deepEqual(sent, ["first"]);
      const state = await reminders.loadReminderState(statePath);
      const files = [fileWith("P1", realpathSync(FILE), "first !2026-12-05 08:30", "second !2026-12-05 08:30")];
      assert.deepEqual(reminders.scanReminderCandidates(files, state.fired, NOW).fire.map((item) => item.title), ["second"]);
    } finally {
      release.resolve();
      await stop();
    }
  });

  test("stopping a timer-started scan waits for persistence and cancels later passes", { timeout: 5000 }, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const scheduled = deferred<void>();
    const started = deferred<void>();
    const release = deferred<void>();
    const intervalMs = 50;
    const timeout = globalThis.setTimeout;
    t.mock.method(globalThis, "setTimeout", (...args: Parameters<typeof timeout>) => {
      const timer = timeout(...args);
      if (args[1] === intervalMs) scheduled.resolve();
      return timer;
    });
    const statePath = join(SCAN_HOME, "stopped-second-pass.json");
    const text = "retry !2026-12-05 08:30";
    writeFileSync(FILE, `- [ ] ${text}\n`);
    let calls = 0;
    const stop = reminders.startReminderScanner({
      paseo: ctx.paseo,
      notifications: { send: async () => {
        if (++calls === 1) return { status: "rate_limited" };
        started.resolve();
        await release.promise;
        return { status: "sent", notificationId: "n" };
      } },
      statePath,
      intervalMs,
      now: () => NOW,
    });
    try {
      await scheduled.promise;
      t.mock.timers.tick(intervalMs);
      await started.promise;
      const stopped = stop();
      release.resolve();
      await stopped;
      const key = reminders.reminderKey(realpathSync(FILE), Date.parse("2026-12-05T08:30:00"), text);
      assert.equal((await reminders.loadReminderState(statePath)).fired[key], NOW);
      t.mock.timers.tick(intervalMs * 3);
      assert.equal(calls, 2);
    } finally {
      release.resolve();
      await stop();
    }
  });

  test("long notification text fits API limits without changing reminder identity", { timeout: 5000 }, async () => {
    const received = deferred<PluginNotificationSendInput>();
    const statePath = join(SCAN_HOME, "long-notification.json");
    const title = `${"x".repeat(159)}\u{20000}${"y".repeat(30)}`;
    const text = `${title} !2026-12-05 08:30`;
    projects[0].projectDisplayName = `${"p".repeat(499)}\u{20000}${"q".repeat(30)}`;
    writeFileSync(FILE, `- [ ] ${text}\n`);
    const stop = reminders.startReminderScanner({
      paseo: ctx.paseo,
      notifications: { send: async (input) => {
        received.resolve(input);
        return { status: "sent", notificationId: "n" };
      } },
      statePath,
      now: () => NOW,
    });
    try {
      const notification = await received.promise;
      await stop();
      assert.equal(notification.title, "x".repeat(159));
      assert.equal(notification.body, "p".repeat(499));
      const key = reminders.reminderKey(realpathSync(FILE), Date.parse("2026-12-05T08:30:00"), text);
      assert.equal(notification.key, reminders.notificationKey(key));
      assert.equal((await reminders.loadReminderState(statePath)).fired[key], NOW);
      assert.equal(read(), `- [ ] ${text}\n`);
    } finally {
      await stop();
    }
  });

  test("scanReminderCandidates fires due open tasks, skips done, future, fired, and duplicates", () => {
    const key = reminders.reminderKey("/a/TODO.md", Date.parse("2026-12-05T08:00:00"), "past !2026-12-05 08:00");
    const scan = reminders.scanReminderCandidates(
      [
        fileWith("Inbox", "/a/TODO.md",
          "past !2026-12-05 08:00", // due 1h ago → fire
          "past !2026-12-05 08:00", // exact duplicate → covered by the first
          "future !2026-12-06 09:00", // not yet
          "ancient !2026-12-01 09:00", // beyond the 24h grace → expired
        ),
        { label: "P", path: "/b/TODO.md", items: server.parseItems("- [x] done !2026-12-05 08:00\n") },
      ],
      { [key]: NOW - 60_000 },
      NOW,
    );
    // The one fired-key entry matches the first duplicate, so nothing fires.
    assert.equal(scan.fire.length, 0);
    assert.equal(scan.expired.length, 1);
    assert.equal(scan.expired[0].title, "ancient");

    const fresh = reminders.scanReminderCandidates(
      [fileWith("Inbox", "/a/TODO.md", "past !2026-12-05 08:00", "past !2026-12-05 08:00")],
      {},
      NOW,
    );
    assert.equal(fresh.fire.length, 1);
    assert.equal(fresh.fire[0].title, "past");
  });

  test("runReminderScan sends, persists state, and does not refire", async () => {
    rmSync(scanStatePath, { force: true });
    const sent: string[] = [];
    const files = [fileWith("Inbox", "/a/TODO.md", "ping !2026-12-05 08:30")];
    const send = async (candidate: { title: string }) => {
      sent.push(candidate.title);
      return true;
    };
    const first = await reminders.runReminderScan({ files, statePath: scanStatePath, now: NOW, send });
    assert.equal(first.fired, 1);
    assert.deepEqual(sent, ["ping"]);
    assert.ok(existsSync(scanStatePath));

    // A second pass with the same files must not notify again.
    const second = await reminders.runReminderScan({ files, statePath: scanStatePath, now: NOW + 60_000, send });
    assert.equal(second.fired, 0);
    assert.equal(sent.length, 1);
  });

  test("rate-limited sends retry on the next pass instead of being marked fired", async () => {
    rmSync(scanStatePath, { force: true });
    const files = [fileWith("Inbox", "/a/TODO.md", "ping !2026-12-05 08:30")];
    let calls = 0;
    const flaky = async () => {
      calls += 1;
      return calls > 1; // first pass fails, second succeeds
    };
    const first = await reminders.runReminderScan({ files, statePath: scanStatePath, now: NOW, send: flaky });
    assert.equal(first.fired, 0);
    const second = await reminders.runReminderScan({ files, statePath: scanStatePath, now: NOW + 30_000, send: flaky });
    assert.equal(second.fired, 1);
    assert.equal(calls, 2);
  });

  test("expired reminders are silenced once, and edited text re-arms as a new reminder", async () => {
    rmSync(scanStatePath, { force: true });
    const sent: string[] = [];
    const send = async (candidate: { title: string }) => {
      sent.push(candidate.title);
      return true;
    };
    const old = [fileWith("Inbox", "/a/TODO.md", "old !2026-11-01 09:00")];
    const first = await reminders.runReminderScan({ files: old, statePath: scanStatePath, now: NOW, send });
    assert.equal(first.fired, 0);
    assert.equal(first.expired, 1);
    const again = await reminders.runReminderScan({ files: old, statePath: scanStatePath, now: NOW + 60_000, send });
    assert.equal(again.expired, 0);
    assert.equal(sent.length, 0);

    // The user edits the task text: new key, back inside the grace window → fires.
    const edited = [fileWith("Inbox", "/a/TODO.md", "old v2 !2026-12-05 08:00")];
    const third = await reminders.runReminderScan({ files: edited, statePath: scanStatePath, now: NOW + 60_000, send });
    assert.equal(third.fired, 1);
    assert.deepEqual(sent, ["old v2"]);
  });

  test("state survives corruption and prunes entries past retention", async () => {
    mkdirSync(join(SCAN_HOME, "state"), { recursive: true });
    writeFileSync(scanStatePath, "not json", "utf8");
    const state = await reminders.loadReminderState(scanStatePath);
    assert.deepEqual(state, { version: 1, fired: {} });

    state.fired["ancient"] = NOW - 31 * 24 * 60 * 60 * 1000;
    state.fired["recent"] = NOW - 60_000;
    assert.equal(reminders.pruneReminderState(state, NOW), true);
    assert.deepEqual(Object.keys(state.fired), ["recent"]);
  });

  test("state replacement preserves links and permissions without truncating the old inode", async () => {
    const directory = mkdtempSync(join(SCAN_HOME, "atomic-"));
    const target = join(directory, "state.json");
    const alias = join(directory, "alias.json");
    const previous = join(directory, "previous.json");
    const initial = { version: 1 as const, fired: { first: NOW } };
    await reminders.saveReminderState(target, initial);
    chmodSync(target, 0o640);
    linkSync(target, previous);
    symlinkSync(target, alias);
    const next = { version: 1 as const, fired: { first: NOW, second: NOW + 1 } };
    await reminders.saveReminderState(alias, next);
    assert.deepEqual(await reminders.loadReminderState(alias), next);
    assert.deepEqual(await reminders.loadReminderState(previous), initial);
    assert.equal(lstatSync(alias).isSymbolicLink(), true);
    assert.equal(statSync(target).mode & 0o777, 0o640);
    assert.deepEqual(readdirSync(directory).sort(), ["alias.json", "previous.json", "state.json"]);
  });

  test("failed state replacement leaves existing data intact and removes temporary files", async () => {
    const directory = mkdtempSync(join(SCAN_HOME, "failed-write-"));
    const target = join(directory, "state.json");
    mkdirSync(target);
    writeFileSync(join(target, "keep"), "unchanged");
    await assert.rejects(reminders.saveReminderState(target, { version: 1, fired: {} }));
    assert.equal(readFileSync(join(target, "keep"), "utf8"), "unchanged");
    assert.deepEqual(readdirSync(directory), ["state.json"]);
  });

  test("notificationKey stays within the 128-char limit and is stable", () => {
    const long = reminders.reminderKey("/very/long/path/TODO.md", NOW, "x".repeat(500));
    const key = reminders.notificationKey(long);
    assert.ok(key.length <= 128);
    assert.equal(key, reminders.notificationKey(long));
    assert.notEqual(key, reminders.notificationKey(`${long}changed`));
  });

  test("collectTodoFiles deduplicates symlinked aliases and falls back to inbox on project listing failure", async () => {
    const inboxFile = join(HOME, "TODO.md");
    const alias = join(SANDBOX, "scan-alias");
    try {
      writeFileSync(inboxFile, "- [ ] inbox task !2026-12-05 08:00\n");
      writeFileSync(FILE, "- [ ] proj task !2026-12-05 08:30\n");
      rmSync(alias, { force: true });
      symlinkSync(ROOT, alias);
      projects = [
        { projectId: P, projectRootPath: ROOT, projectDisplayName: "P1" },
        { projectId: "p2", projectRootPath: alias, projectDisplayName: "P2" },
      ];
      const collected = await reminders.collectTodoFiles(ctx.paseo);
      assert.equal(collected.length, 2);

      const failingPaseo = {
        projects: { list: async () => { throw new Error("daemon offline"); } },
      } as unknown as Parameters<typeof reminders.collectTodoFiles>[0];
      const fallback = await reminders.collectTodoFiles(failingPaseo);
      assert.equal(fallback.length, 1);
      assert.equal(fallback[0].label, "Inbox");
      assert.equal(fallback[0].items.length, 1);
    } finally {
      rmSync(alias, { force: true });
      rmSync(inboxFile, { force: true });
    }
  });

  test("collectTodoFiles deduplicates a project TODO.md symlinked to the inbox file", async () => {
    const inboxFile = join(HOME, "TODO.md");
    const backup = join(SANDBOX, "project-backup.md");
    try {
      writeFileSync(inboxFile, "- [ ] inbox task !2026-12-05 08:00\n");
      writeFileSync(FILE, "- [ ] proj task !2026-12-05 08:30\n");
      // The project's TODO.md is a file-level symlink to the inbox file.
      renameSync(FILE, backup);
      symlinkSync(inboxFile, FILE);
      const collected = await reminders.collectTodoFiles(ctx.paseo);
      assert.equal(collected.length, 1);
      assert.equal(collected[0].label, "Inbox");
      assert.equal(collected[0].items.length, 1);
      assert.equal(collected[0].items[0].text, "inbox task !2026-12-05 08:00");
    } finally {
      rmSync(FILE, { force: true });
      renameSync(backup, FILE);
      rmSync(inboxFile, { force: true });
    }
  });

  test("collectTodoFiles isolates a per-file read failure instead of dropping every reminder", async () => {
    const inboxFile = join(HOME, "TODO.md");
    try {
      writeFileSync(inboxFile, "- [ ] inbox task !2026-12-05 08:00\n");
      // Replace the project TODO.md with a directory so readFile fails (EISDIR).
      rmSync(FILE, { force: true });
      mkdirSync(FILE);
      const collected = await reminders.collectTodoFiles(ctx.paseo);
      assert.equal(collected.length, 1);
      assert.equal(collected[0].label, "Inbox");
      assert.equal(collected[0].items.length, 1);
    } finally {
      rmSync(FILE, { recursive: true, force: true });
      rmSync(inboxFile, { force: true });
    }
  });

  test("reminderBody pairs the project label with the relative label and overdue suffix", () => {
    const dueAt = Date.parse("2026-12-05T08:00:00");
    const candidate = {
      key: "k",
      title: "task",
      dueAt,
      path: "/a/TODO.md",
      projectLabel: "Inbox",
    };
    // Overdue by 1 hour at NOW (09:00): suffix present.
    assert.match(reminders.reminderBody(candidate, NOW), /^Inbox · /);
    assert.match(reminders.reminderBody(candidate, NOW), /1h overdue$/);
    // Under one minute of lateness: no overdue suffix.
    assert.equal(
      reminders.reminderBody(candidate, dueAt + 30_000).includes("overdue"),
      false,
    );
  });

  test("cold-start collectTodoFiles scans inbox and cached projects, deduplicates symlinks, and survives corruption", async () => {
    const inboxFile = join(HOME, "TODO.md");
    const targetsPath = join(SCAN_HOME, "cold-targets.json");
    const alias = join(SANDBOX, "zz-cold-alias");
    const missing = join(SANDBOX, "deleted-project", "TODO.md");
    try {
      writeFileSync(inboxFile, "- [ ] inbox cold !2026-12-05 08:00\n");
      writeFileSync(FILE, "- [ ] proj cold !2026-12-05 08:30\n");
      rmSync(alias, { force: true });
      symlinkSync(ROOT, alias);
      await reminders.saveReminderTargets(targetsPath, [
        { label: "P1", path: FILE },
        { label: "Alias", path: join(alias, "TODO.md") },
        { label: "InboxDup", path: inboxFile },
        { label: "Deleted", path: missing },
      ]);

      const collected = await reminders.collectTodoFiles(null, { targetsPath });
      assert.deepEqual(
        collected.map((file) => ({ label: file.label, count: file.items.length })),
        [
          { label: "Inbox", count: 1 },
          { label: "Deleted", count: 0 },
          { label: "P1", count: 1 },
        ],
      );
      assert.equal(collected[2].path, realpathSync(FILE));

      // Corrupt cache degrades to Inbox only instead of failing.
      writeFileSync(targetsPath, "{broken", "utf8");
      const degraded = await reminders.collectTodoFiles(null, { targetsPath });
      assert.deepEqual(
        degraded.map((file) => file.label),
        ["Inbox"],
      );
    } finally {
      rmSync(alias, { force: true });
      rmSync(inboxFile, { force: true });
      rmSync(targetsPath, { force: true });
    }
  });

  test("collectTodoFiles refreshes targets cache and falls back to it when project listing fails", async () => {
    const inboxFile = join(HOME, "TODO.md");
    const targetsPath = join(SCAN_HOME, "sync-targets.json");
    try {
      writeFileSync(inboxFile, "- [ ] inbox task !2026-12-05 08:00\n");
      writeFileSync(FILE, "- [ ] proj task !2026-12-05 08:30\n");
      rmSync(targetsPath, { force: true });

      await reminders.collectTodoFiles(ctx.paseo, { targetsPath });
      const cached = await reminders.loadReminderTargets(targetsPath);
      assert.deepEqual(cached, [{ label: "P1", path: FILE }]);

      // Unchanged target list is a no-op write.
      assert.equal(await reminders.syncReminderTargets(targetsPath, cached), false);

      // Transient projects.list() failure still scans cached projects alongside Inbox.
      const failingPaseo = {
        projects: { list: async () => { throw new Error("daemon offline"); } },
      } as unknown as Parameters<typeof reminders.collectTodoFiles>[0];
      const fallback = await reminders.collectTodoFiles(failingPaseo, { targetsPath });
      assert.deepEqual(
        fallback.map((file) => file.label),
        ["Inbox", "P1"],
      );

      // Clearing all projects updates the existing cache file; absent file stays absent on empty or invalid-only input.
      assert.equal(await reminders.syncReminderTargets(targetsPath, []), true);
      assert.deepEqual(await reminders.loadReminderTargets(targetsPath), []);
      rmSync(targetsPath, { force: true });
      assert.equal(await reminders.syncReminderTargets(targetsPath, []), false);
      assert.equal(existsSync(targetsPath), false);
      assert.equal(
        await reminders.syncReminderTargets(targetsPath, [
          { label: "", path: FILE },
          { label: "MissingPath", path: "" },
        ]),
        false,
      );
      assert.equal(existsSync(targetsPath), false);
    } finally {
      rmSync(inboxFile, { force: true });
      rmSync(targetsPath, { force: true });
    }
  });

  test("extractCachedTargets deduplicates symlink aliases deterministically regardless of input order", () => {
    const inboxCanonical = "/real/home/TODO.md";
    const sharedCanonical = "/real/repo/TODO.md";
    const otherCanonical = "/real/other/TODO.md";
    const entryA = { label: "Alpha", path: "/links/a-alias/TODO.md", canonicalPath: sharedCanonical };
    const entryZ = { label: "Zeta", path: "/links/z-alias/TODO.md", canonicalPath: sharedCanonical };
    const entrySamePathLaterLabel = {
      label: "Beta",
      path: "/links/a-alias/TODO.md",
      canonicalPath: sharedCanonical,
    };
    const other = { label: "Other", path: "/real/other/TODO.md", canonicalPath: otherCanonical };
    const inboxAlias = { label: "HomeLink", path: "/links/0-home/TODO.md", canonicalPath: inboxCanonical };

    const expected = [
      { label: "Alpha", path: "/links/a-alias/TODO.md" },
      { label: "Other", path: "/real/other/TODO.md" },
    ];
    assert.deepEqual(
      reminders.extractCachedTargets(
        [entryZ, other, entrySamePathLaterLabel, inboxAlias, entryA],
        inboxCanonical,
      ),
      expected,
    );
    assert.deepEqual(
      reminders.extractCachedTargets(
        [entryA, inboxAlias, entryZ, other, entrySamePathLaterLabel],
        inboxCanonical,
      ),
      expected,
    );
  });

  test("syncReminderTargets ignores stale snapshot revisions after a newer revision is applied", async () => {
    const targetsPath = join(SCAN_HOME, "revision-targets.json");
    rmSync(targetsPath, { force: true });
    try {
      const staleRev = reminders.nextReminderTargetsRevision();
      const freshRev = reminders.nextReminderTargetsRevision();
      const fresh = [{ label: "Fresh", path: join(SANDBOX, "fresh", "TODO.md") }];
      const stale = [{ label: "Stale", path: join(SANDBOX, "stale", "TODO.md") }];

      // Newer snapshot persists first.
      assert.equal(await reminders.syncReminderTargets(targetsPath, fresh, freshRev), true);
      assert.deepEqual(await reminders.loadReminderTargets(targetsPath), fresh);

      // Older snapshot arriving later must not overwrite the newer cache.
      assert.equal(await reminders.syncReminderTargets(targetsPath, stale, staleRev), false);
      assert.deepEqual(await reminders.loadReminderTargets(targetsPath), fresh);

      // Even when a newer snapshot matches what is already on disk (no-op write),
      // its revision still blocks an older snapshot from overwriting it.
      const olderThanNoopRev = reminders.nextReminderTargetsRevision();
      const noopRev = reminders.nextReminderTargetsRevision();
      assert.equal(await reminders.syncReminderTargets(targetsPath, fresh, noopRev), false);
      assert.equal(await reminders.syncReminderTargets(targetsPath, stale, olderThanNoopRev), false);
      assert.deepEqual(await reminders.loadReminderTargets(targetsPath), fresh);

      // A subsequent newer revision still updates normally.
      const latestRev = reminders.nextReminderTargetsRevision();
      const latest = [{ label: "Latest", path: join(SANDBOX, "latest", "TODO.md") }];
      assert.equal(await reminders.syncReminderTargets(targetsPath, latest, latestRev), true);
      assert.deepEqual(await reminders.loadReminderTargets(targetsPath), latest);
    } finally {
      rmSync(targetsPath, { force: true });
    }
  });

  test("createReminderScanner notifies on cold start and immediately upgrades when setPaseo attaches while idle", { timeout: 5000 }, async (t) => {
    const inboxFile = join(HOME, "TODO.md");
    const statePath = join(SCAN_HOME, "cold-upgrade-state.json");
    const targetsPath = join(SCAN_HOME, "cold-upgrade-targets.json");
    rmSync(statePath, { force: true });
    rmSync(targetsPath, { force: true });
    const intervalMs = 60_000;
    const idleScheduled = deferred<ReturnType<typeof setTimeout>>();
    const clearedTimers: unknown[] = [];
    const timeout = globalThis.setTimeout;
    const clear = globalThis.clearTimeout;
    t.mock.method(globalThis, "setTimeout", (...args: Parameters<typeof timeout>) => {
      const timer = timeout(...args);
      if (args[1] === intervalMs) idleScheduled.resolve(timer);
      return timer;
    });
    t.mock.method(globalThis, "clearTimeout", (...args: Parameters<typeof clear>) => {
      if (args[0] !== undefined) clearedTimers.push(args[0]);
      return clear(...args);
    });
    const inboxSent = deferred<PluginNotificationSendInput>();
    const projectSent = deferred<PluginNotificationSendInput>();
    const sent: string[] = [];
    let scanner: ReturnType<typeof reminders.createReminderScanner> | null = null;
    try {
      writeFileSync(inboxFile, "- [ ] inbox ping !2026-12-05 08:00\n");
      writeFileSync(FILE, "- [ ] project ping !2026-12-05 08:30\n");
      scanner = reminders.createReminderScanner({
        notifications: {
          send: async (input) => {
            sent.push(input.title);
            if (input.title === "inbox ping") inboxSent.resolve(input);
            if (input.title === "project ping") projectSent.resolve(input);
            return { status: "sent", notificationId: "n" };
          },
        },
        statePath,
        targetsPath,
        intervalMs,
        now: () => NOW,
      });

      // Cold pass notifies Inbox, persists state, and enters the idle interval timer.
      await inboxSent.promise;
      const idleTimer = await idleScheduled.promise;
      assert.deepEqual(sent, ["inbox ping"]);

      // Attaching paseo while idle clears the pending timer and immediately runs a live scan.
      scanner.setPaseo(ctx.paseo);
      assert.ok(clearedTimers.includes(idleTimer));
      await projectSent.promise;
      await scanner.stop();
      assert.deepEqual(sent, ["inbox ping", "project ping"]);
      assert.deepEqual(await reminders.loadReminderTargets(targetsPath), [{ label: "P1", path: FILE }]);
    } finally {
      await scanner?.stop();
      rmSync(inboxFile, { force: true });
      rmSync(statePath, { force: true });
      rmSync(targetsPath, { force: true });
    }
  });

  test("createReminderScanner queues a live rescan if setPaseo arrives during an in-flight cold pass", { timeout: 5000 }, async () => {
    const inboxFile = join(HOME, "TODO.md");
    const statePath = join(SCAN_HOME, "inflight-upgrade-state.json");
    const targetsPath = join(SCAN_HOME, "inflight-upgrade-targets.json");
    rmSync(statePath, { force: true });
    rmSync(targetsPath, { force: true });
    const coldSending = deferred<void>();
    const releaseCold = deferred<void>();
    const projectSent = deferred<void>();
    let scanner: ReturnType<typeof reminders.createReminderScanner> | null = null;
    try {
      writeFileSync(inboxFile, "- [ ] cold task !2026-12-05 08:00\n");
      writeFileSync(FILE, "- [ ] live project task !2026-12-05 08:30\n");
      scanner = reminders.createReminderScanner({
        notifications: {
          send: async (input) => {
            if (input.title === "cold task") {
              coldSending.resolve();
              await releaseCold.promise;
            } else if (input.title === "live project task") {
              projectSent.resolve();
            }
            return { status: "sent", notificationId: "n" };
          },
        },
        statePath,
        targetsPath,
        intervalMs: 60_000,
        now: () => NOW,
      });

      await coldSending.promise;
      scanner.setPaseo(ctx.paseo);
      releaseCold.resolve();
      await projectSent.promise;
      await scanner.stop();
      assert.deepEqual(await reminders.loadReminderTargets(targetsPath), [{ label: "P1", path: FILE }]);
    } finally {
      releaseCold.resolve();
      await scanner?.stop();
      rmSync(inboxFile, { force: true });
      rmSync(statePath, { force: true });
      rmSync(targetsPath, { force: true });
    }
  });

  test("index.server starts scanning on load and unregisters bootstrap hooks once paseo is captured", { timeout: 5000 }, async () => {
    const inboxFile = join(HOME, "TODO.md");
    const statePath = reminders.defaultReminderStatePath(server.PASEO_HOME);
    const targetsPath = reminders.defaultReminderTargetsPath(server.PASEO_HOME);
    rmSync(statePath, { force: true });
    rmSync(targetsPath, { force: true });

    const dueToken = formatReminderToken(Date.now() - 60_000);
    const inboxFired = deferred<PluginNotificationSendInput>();
    const projectFired = deferred<PluginNotificationSendInput>();
    const hooks = new Map<string, { handler: (payload: unknown, context: PluginHandlerContext) => Promise<void>; removed: boolean }>();
    const rpcHandlers = new Map<string, (input: unknown, context: PluginHandlerContext) => unknown>();

    const fakeServer = {
      notifications: {
        send: async (input: PluginNotificationSendInput) => {
          if (input.title === "entry inbox") inboxFired.resolve(input);
          if (input.title === "entry project") projectFired.resolve(input);
          return { status: "sent" as const, notificationId: "n" };
        },
      },
      addHook: (name: string, handler: (payload: unknown, context: PluginHandlerContext) => Promise<void>) => {
        const entry = { handler, removed: false };
        hooks.set(name, entry);
        return () => { entry.removed = true; };
      },
      handle: (contract: { name: string }, handler: (input: unknown, context: PluginHandlerContext) => unknown) => {
        rpcHandlers.set(contract.name, handler);
      },
    } as unknown as PluginServerContext;

    let cleanup: (() => void | Promise<void>) | undefined;
    try {
      writeFileSync(inboxFile, `- [ ] entry inbox ${dueToken}\n`);
      writeFileSync(FILE, `- [ ] entry project ${dueToken}\n`);
      cleanup = serverEntry.default(fakeServer);

      // Cold start notifies Inbox before any RPC or hook runs.
      await inboxFired.promise;
      assert.deepEqual([...hooks.keys()].sort(), ["agent.turn.before", "workspace.create.after"]);
      assert.equal(hooks.get("agent.turn.before")?.removed, false);

      // A background hook captures paseo, upgrades the scanner, and unregisters bootstrap hooks.
      await hooks.get("workspace.create.after")!.handler({}, ctx);
      assert.equal(hooks.get("workspace.create.after")?.removed, true);
      assert.equal(hooks.get("agent.turn.before")?.removed, true);
      await projectFired.promise;

      // listTodos also keeps the cached project targets synchronized.
      rmSync(targetsPath, { force: true });
      await rpcHandlers.get("todo.list")!({}, ctx);
      assert.deepEqual(await reminders.loadReminderTargets(targetsPath), [{ label: "P1", path: FILE }]);
    } finally {
      await cleanup?.();
      rmSync(inboxFile, { force: true });
      rmSync(statePath, { force: true });
      rmSync(targetsPath, { force: true });
    }
  });
});
