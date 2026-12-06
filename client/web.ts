import { useEffect, useLayoutEffect } from "react";
import { Platform, type ScrollView as NativeScrollView, type View } from "react-native";
import {
  canConsumeHorizontalWheelDelta,
  createHorizontalDragScroll,
  findPopoverOverlayTarget,
  type PopoverDomNode,
  wheelDeltaToHorizontalPx,
} from "../shared/todo";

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
export function useHorizontalMouseScroll(ref: { current: NativeScrollView | null }) {
  useEffect(() => {
    if (Platform.OS !== "web") return;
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
      // Pinned at the edge this delta pushes toward: leave the event's default
      // alone so the wheel keeps scrolling the page vertically.
      if (!canConsumeHorizontalWheelDelta(scroller, delta)) return;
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

type DomStyleNode = PopoverDomNode & {
  style?: {
    display?: string;
    pointerEvents?: string;
  };
};

/**
 * Hides the enclosing Paseo `MenuOverlay` (or `FloatingSurface` fallback) on
 * web while `suppressed` is true, so a corner-pinned duplicate leaves neither
 * its host chrome (`minWidth: 280` card/border/shadow) nor its duplicate
 * full-screen dismiss backdrop behind. Restores prior inline styles on cleanup.
 */
export function useSuppressWebPopoverSurface(
  ref: { current: View | null },
  suppressed: boolean,
) {
  useLayoutEffect(() => {
    if (!suppressed || Platform.OS !== "web") return;
    const node = ref.current as unknown as PopoverDomNode | null;
    const target = findPopoverOverlayTarget(node) as DomStyleNode | null;
    if (!target?.style) return;
    const { style } = target;
    const prevDisplay = style.display ?? "";
    const prevPointerEvents = style.pointerEvents ?? "";
    style.display = "none";
    style.pointerEvents = "none";
    return () => {
      style.display = prevDisplay;
      style.pointerEvents = prevPointerEvents;
    };
  }, [ref, suppressed]);
}
