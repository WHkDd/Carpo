// @vitest-environment jsdom

import React from "react";
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useKeyboardShortcuts } from "./useKeyboardShortcuts";
import { useStore } from "@/store";

type MockNodeProps = Record<string, unknown> & {
  id?: string;
  children?: React.ReactNode;
};

const { konvaCapture, transformerNodesSpy } = vi.hoisted(() => ({
  konvaCapture: {
    stageProps: null as MockNodeProps | null,
    rects: new Map<string, MockNodeProps>(),
  },
  transformerNodesSpy: vi.fn(),
}));

vi.mock("konva", () => ({
  default: {},
}));

vi.mock("use-image", () => ({
  default: () => [{ width: 1000, height: 1000 } as HTMLImageElement, "loaded"],
}));

vi.mock("@/hooks/useElementSize", () => ({
  useElementSize: () => ({ width: 800, height: 600 }),
}));

vi.mock("react-konva", () => {
  const container = document.createElement("div");
  const mockStage = {
    container: () => container,
    scaleX: () => 1,
    scaleY: () => 1,
    x: () => 0,
    y: () => 0,
    getPointerPosition: () => ({ x: 50, y: 50 }),
    getIntersection: () => null,
  };
  const Stage = React.forwardRef((props: MockNodeProps, ref: React.ForwardedRef<unknown>) => {
    konvaCapture.stageProps = props;
    if (typeof ref === "function") ref(mockStage);
    else if (ref) ref.current = mockStage;
    return <div data-testid="mock-stage">{props.children}</div>;
  });
  const Layer = ({ children }: MockNodeProps) => <>{children}</>;
  const Image = () => null;
  const Line = () => null;
  const Group = ({ children }: MockNodeProps) => <>{children}</>;
  const Text = () => null;
  const Rect = React.forwardRef((props: MockNodeProps, ref: React.ForwardedRef<unknown>) => {
    const id = props.id;
    React.useEffect(() => {
      return () => {
        if (id) konvaCapture.rects.delete(id);
      };
    }, [id]);
    if (id) {
      konvaCapture.rects.set(id, props);
      const mockRect = {
        id: () => id,
        x: () => Number(props.x ?? 0),
        y: () => Number(props.y ?? 0),
        offsetX: () => Number(props.offsetX ?? 0),
        offsetY: () => Number(props.offsetY ?? 0),
      };
      if (typeof ref === "function") ref(mockRect);
      else if (ref) ref.current = mockRect;
    }
    return null;
  });
  const Transformer = React.forwardRef((_props: MockNodeProps, ref: React.ForwardedRef<unknown>) => {
    const mockTransformer = {
      nodes: transformerNodesSpy,
      getLayer: () => ({ batchDraw: vi.fn() }),
    };
    if (typeof ref === "function") ref(mockTransformer);
    else if (ref) ref.current = mockTransformer;
    return null;
  });
  return { Stage, Layer, Image, Line, Group, Text, Rect, Transformer };
});

import { ImageCanvas } from "./ImageCanvas";

function makeBlock(id: string, x = 10, y = 20) {
  return {
    id,
    x,
    y,
    w: 50,
    h: 40,
    articleId: null,
    articleOrder: null,
  };
}

function makeKonvaMouseEvent(
  id: string,
  opts: { button?: number; shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean } = {}
) {
  return {
    cancelBubble: false,
    target: { id: () => id },
    evt: {
      button: opts.button ?? 0,
      shiftKey: opts.shiftKey ?? false,
      metaKey: opts.metaKey ?? false,
      ctrlKey: opts.ctrlKey ?? false,
    },
  };
}

function fireRectEvent(
  id: string,
  handler: "onMouseDown" | "onClick" | "onDragStart",
  opts?: { button?: number; shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean }
) {
  const rectProps = konvaCapture.rects.get(id);
  if (!rectProps) throw new Error(`Rect ${id} not rendered`);
  const fn = rectProps[handler] as ((e: unknown) => void) | undefined;
  fn?.(makeKonvaMouseEvent(id, opts));
}

beforeEach(() => {
  transformerNodesSpy.mockClear();
  konvaCapture.stageProps = null;
  konvaCapture.rects.clear();
  const s = useStore.getState();
  [...s.files].forEach((f) => s.removeFile(f.id));
  s.addFile({
    id: "f1",
    path: "/tmp/a.png",
    name: "a.png",
    ext: "png",
    kind: "image",
  });
  s.setRecognitionMode("grouped");
  useStore.setState({ manualDrawMode: false });
});

afterEach(() => {
  cleanup();
});

describe("useKeyboardShortcuts", () => {
  it("does not preventDefault Cmd+G when manualDrawMode is off (browse mode)", () => {
    renderHook(() => useKeyboardShortcuts({ onDeleteSelected: vi.fn() }));
    const event = new KeyboardEvent("keydown", {
      key: "g",
      metaKey: true,
      cancelable: true,
    });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });

  it("handles Cmd+G and arrow nudge in manual draw mode, and yields to open modals", () => {
    const s = useStore.getState();
    useStore.setState({ manualDrawMode: true });
    s.addBlock("f1", 1, makeBlock("b1"));
    s.pushSelection("f1", 1, "b1");

    renderHook(() => useKeyboardShortcuts({ onDeleteSelected: vi.fn() }));

    // Open modal blocks canvas shortcuts.
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.appendChild(dialog);
    try {
      const blocked = new KeyboardEvent("keydown", {
        key: "ArrowRight",
        cancelable: true,
      });
      window.dispatchEvent(blocked);
      expect(blocked.defaultPrevented).toBe(false);
      expect(useStore.getState().getPageState("f1", 1).blocks[0]!.x).toBe(10);
    } finally {
      dialog.remove();
    }

    // Without a modal, ArrowRight nudges the selected block.
    act(() => {
      const arrow = new KeyboardEvent("keydown", {
        key: "ArrowRight",
        cancelable: true,
      });
      window.dispatchEvent(arrow);
      expect(arrow.defaultPrevented).toBe(true);
    });
    expect(useStore.getState().getPageState("f1", 1).blocks[0]!.x).toBe(11);
  });

  it("distinguishes plain Delete from Shift/Cmd/Ctrl+Delete and ignores key repeat", () => {
    const s = useStore.getState();
    useStore.setState({ manualDrawMode: true });
    s.addBlock("f1", 1, makeBlock("b1"));
    s.pushSelection("f1", 1, "b1");
    const onDeleteSelected = vi.fn();

    renderHook(() => useKeyboardShortcuts({ onDeleteSelected }));

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", cancelable: true }));
    expect(onDeleteSelected).toHaveBeenLastCalledWith(false);

    const repeatEv = new KeyboardEvent("keydown", {
      key: "Backspace",
      repeat: true,
      cancelable: true,
    });
    window.dispatchEvent(repeatEv);
    expect(repeatEv.defaultPrevented).toBe(true);
    expect(onDeleteSelected).toHaveBeenCalledTimes(1);

    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Delete", shiftKey: true, cancelable: true })
    );
    expect(onDeleteSelected).toHaveBeenLastCalledWith(true);

    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Backspace", metaKey: true, cancelable: true })
    );
    expect(onDeleteSelected).toHaveBeenLastCalledWith(true);

    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Backspace", altKey: true, cancelable: true })
    );
    expect(onDeleteSelected).toHaveBeenCalledTimes(3);
  });

  it("clears cross-page selection and editingBlock on Escape, and respects enabled=false", () => {
    const s = useStore.getState();
    useStore.setState({ manualDrawMode: true });
    s.addBlock("f1", 1, makeBlock("b1"));
    s.addBlock("f1", 2, makeBlock("b2"));
    s.pushSelection("f1", 1, "b1");
    s.pushSelection("f1", 2, "b2");

    const { rerender } = renderHook(
      ({ enabled }) => useKeyboardShortcuts({ onDeleteSelected: vi.fn(), enabled }),
      { initialProps: { enabled: false } }
    );

    const disabledEsc = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    window.dispatchEvent(disabledEsc);
    expect(disabledEsc.defaultPrevented).toBe(false);
    expect(useStore.getState().getFileSelectionOrder("f1")).toHaveLength(2);

    rerender({ enabled: true });
    const clearEsc = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    window.dispatchEvent(clearEsc);
    expect(clearEsc.defaultPrevented).toBe(true);
    expect(useStore.getState().getFileSelectionOrder("f1")).toEqual([]);

    // Also exits grouped-block editing state.
    s.setEditingBlock("f1", { page: 1, blockId: "g1" });
    const editEsc = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    window.dispatchEvent(editEsc);
    expect(editEsc.defaultPrevented).toBe(true);
    expect(useStore.getState().getEditingBlockId("f1", 1)).toBe(null);
  });
});

describe("ImageCanvas selection and delete interaction", () => {
  beforeEach(() => {
    useStore.setState({ manualDrawMode: true });
    const s = useStore.getState();
    s.addBlock("f1", 1, makeBlock("b1", 10, 10));
    s.addBlock("f1", 1, makeBlock("b2", 100, 10));
    s.addBlock("f1", 1, makeBlock("b3", 200, 10));
    s.pushSelection("f1", 1, "b1");
    s.pushSelection("f1", 1, "b2");
    s.pushSelection("f1", 1, "b3");
  });

  it("plain Delete removes only the active focused block, while Shift+Delete removes all on page", () => {
    render(<ImageCanvas />);

    // Focus defaults to b3; verify Transformer is attached to b3.
    const lastAttachedIds = () => {
      const lastCall = transformerNodesSpy.mock.calls.at(-1)?.[0] as
        | Array<{ id: () => string }>
        | undefined;
      return (lastCall ?? []).map((n) => n.id());
    };
    expect(lastAttachedIds()).toEqual(["b3"]);

    // Click b1 once to move focus to b1 without deselecting.
    act(() => {
      fireRectEvent("b1", "onMouseDown");
      fireRectEvent("b1", "onClick");
    });
    expect(useStore.getState().getSelectionOrder("f1", 1)).toEqual(["b1", "b2", "b3"]);
    expect(lastAttachedIds()).toEqual(["b1"]);

    // Plain Backspace deletes only b1, keeping b2 and b3 selected.
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", cancelable: true }));
    });
    expect(useStore.getState().getPageState("f1", 1).blocks.map((b) => b.id)).toEqual([
      "b2",
      "b3",
    ]);
    expect(useStore.getState().getSelectionOrder("f1", 1)).toEqual(["b2", "b3"]);

    // Shift+Delete deletes all remaining selected blocks on the current page.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Delete", shiftKey: true, cancelable: true })
      );
    });
    expect(useStore.getState().getPageState("f1", 1).blocks).toEqual([]);
    expect(useStore.getState().getSelectionOrder("f1", 1)).toEqual([]);
  });

  it("Shift+Delete with more than 5 selected blocks prompts confirm and Escape closes only the dialog", () => {
    const s = useStore.getState();
    s.addBlock("f1", 1, makeBlock("b4", 300, 10));
    s.addBlock("f1", 1, makeBlock("b5", 400, 10));
    s.addBlock("f1", 1, makeBlock("b6", 500, 10));
    s.pushSelection("f1", 1, "b4");
    s.pushSelection("f1", 1, "b5");
    s.pushSelection("f1", 1, "b6");

    render(<ImageCanvas />);

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Backspace", metaKey: true, cancelable: true })
      );
    });
    expect(screen.getByRole("alertdialog")).toBeTruthy();

    // Pressing Escape dismisses the confirm dialog without clearing selection.
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(useStore.getState().getSelectionOrder("f1", 1)).toHaveLength(6);
  });

  it("two-step click deselects focused block, drag cancels pending deselect, and modifier click deselects immediately", () => {
    render(<ImageCanvas />);

    // First click on non-focused b1 focuses b1; second stationary click deselects b1.
    act(() => {
      fireRectEvent("b1", "onMouseDown");
      fireRectEvent("b1", "onClick");
    });
    expect(useStore.getState().getSelectionOrder("f1", 1)).toEqual(["b1", "b2", "b3"]);

    act(() => {
      fireRectEvent("b1", "onMouseDown");
      fireRectEvent("b1", "onClick");
    });
    expect(useStore.getState().getSelectionOrder("f1", 1)).toEqual(["b2", "b3"]);

    // Focus falls to b3; dragging b3 must not deselect it.
    act(() => {
      fireRectEvent("b3", "onMouseDown");
      fireRectEvent("b3", "onDragStart");
      fireRectEvent("b3", "onClick");
    });
    expect(useStore.getState().getSelectionOrder("f1", 1)).toEqual(["b2", "b3"]);

    // Cmd+click on non-focused b2 removes b2 in a single click.
    act(() => {
      fireRectEvent("b2", "onMouseDown", { metaKey: true });
      fireRectEvent("b2", "onClick", { metaKey: true });
    });
    expect(useStore.getState().getSelectionOrder("f1", 1)).toEqual(["b3"]);

    // Right-clicking an unselected block does not add it to selection.
    act(() => {
      fireRectEvent("b1", "onMouseDown", { button: 2 });
    });
    expect(useStore.getState().getSelectionOrder("f1", 1)).toEqual(["b3"]);

    // Clicking empty canvas does not clear selection.
    act(() => {
      const stageTarget = { getStage: () => stageTarget };
      (konvaCapture.stageProps?.onMouseDown as ((e: unknown) => void) | undefined)?.({
        target: stageTarget,
        evt: { button: 0 },
      });
    });
    expect(useStore.getState().getSelectionOrder("f1", 1)).toEqual(["b3"]);
  });

  it("grouped block enters edit mode on click and exits on second click without dragging", () => {
    const s = useStore.getState();
    s.clearSelection("f1", 1);
    s.addArticle("f1", 1, { id: "a1", num: 1, title: "报道1" }, ["b1"]);
    s.setSelectedArticleIds(["a1"]);

    render(<ImageCanvas />);

    act(() => {
      fireRectEvent("b1", "onMouseDown");
      fireRectEvent("b1", "onClick");
    });
    expect(useStore.getState().getEditingBlockId("f1", 1)).toBe("b1");

    // Dragging the editing block keeps it in edit mode.
    act(() => {
      fireRectEvent("b1", "onMouseDown");
      fireRectEvent("b1", "onDragStart");
      fireRectEvent("b1", "onClick");
    });
    expect(useStore.getState().getEditingBlockId("f1", 1)).toBe("b1");

    // Stationary second click exits edit mode.
    act(() => {
      fireRectEvent("b1", "onMouseDown");
      fireRectEvent("b1", "onClick");
    });
    expect(useStore.getState().getEditingBlockId("f1", 1)).toBe(null);
  });
});
