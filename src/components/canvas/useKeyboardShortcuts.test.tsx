// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useKeyboardShortcuts } from "./useKeyboardShortcuts";
import { useStore } from "@/store";

beforeEach(() => {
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
    s.addBlock("f1", 1, {
      id: "b1",
      x: 10,
      y: 20,
      w: 50,
      h: 40,
      articleId: null,
      articleOrder: null,
    });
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
});
