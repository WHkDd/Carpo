// @vitest-environment jsdom

/**
 * Renders the hook against the REAL zustand store — deliberately no
 * `vi.mock("@/store")`.
 *
 * zustand v5 hands the selector result straight to `useSyncExternalStore`,
 * whose snapshot must be referentially stable: a selector that builds a
 * fresh array/object on every call re-renders forever and React throws
 * "Maximum update depth exceeded" (minified error #185) — the blank-window
 * crash the first packaged build of this branch shipped with. Every other
 * suite mocks `@/store` with a plain function applied to a plain object,
 * which can never catch this class of bug; this file is the wiring net.
 * (The repo hit the same class once before — plan.md batch 3's `imageSize`
 * selector — which is exactly why the mistake deserves a permanent test.)
 */

import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useProofreadTrigger } from "./useProofreadTrigger";
import { useStore } from "@/store";
import { getSecret, startProofread } from "@/lib/tauri";
import { confirmDestructive } from "@/lib/confirm";

vi.mock("@/lib/tauri", () => ({
  getSecret: vi.fn(async () => true),
  startProofread: vi.fn(async () => ({ job_id: "job-1" })),
  setSettings: vi.fn(async () => {}),
  renderPage: vi.fn(async () => {
    throw new Error("no renderer in this test");
  }),
  loadRasterImage: vi.fn(async () => {
    throw new Error("no renderer in this test");
  }),
}));
// The real store is the point of this file; the bitmap cache is not, and
// mounting a provider around the hook would say nothing about subscription
// stability.
vi.mock("./PageBitmapCacheContext", () => ({
  usePageBitmapCacheContext: () => ({
    size: 0,
    get: () => null,
    set: () => {
      throw new Error("the proofread path must never write to the bitmap LRU");
    },
    delete: () => false,
    clear: () => {},
  }),
}));
vi.mock("@/lib/confirm", () => ({
  confirmDestructive: vi.fn(async () => true),
}));
vi.mock("@/lib/desktop", () => ({
  enableNotificationsAfterUserAction: vi.fn(async () => {}),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getSecret).mockResolvedValue(true);
  vi.mocked(startProofread).mockResolvedValue({ job_id: "job-1" });
  vi.mocked(confirmDestructive).mockResolvedValue(true);
  const state = useStore.getState();
  [...state.files].forEach((file) => state.removeFile(file.id));
  useStore.setState({ jobStartClaim: null, activeJob: null });
});

describe("useProofreadTrigger against the real store", () => {
  it("mounts at boot (no file open) without a render loop", () => {
    // With an unstable subscription this line alone throws React #185 —
    // `selectAllArticleProofreadTargets` returns a fresh [] per call when
    // no file is open, which is the state the app boots in.
    const { result, rerender } = renderHook(() => useProofreadTrigger());
    expect(result.current.state.hasCurrentTarget).toBe(false);
    expect(result.current.state.allArticleTargetCount).toBe(0);
    rerender();
    expect(result.current.state.error).toBeNull();
  });

  it("stays stable once a page with text is open", () => {
    // The other half of the hazard: with a current target the selector
    // returns a fresh { mode, page } object per call.
    act(() => {
      useStore.getState().addFile({
        id: "f1",
        path: "/tmp/a.png",
        name: "a.png",
        ext: "png",
        kind: "image",
      });
      useStore.getState().setRecognitionMode("whole_file");
      useStore.getState().setPageOcrTexts("f1", { 1: "本埠新聞" });
    });
    const { result, rerender } = renderHook(() => useProofreadTrigger());
    expect(result.current.state.hasCurrentTarget).toBe(true);
    rerender();
    expect(result.current.state.hasCurrentTarget).toBe(true);
  });

  it("catches getSecret rejections into state.error and releases the job claim", async () => {
    vi.mocked(getSecret).mockRejectedValueOnce(new Error("keychain locked"));
    act(() => {
      useStore.getState().addFile({
        id: "f1",
        path: "/tmp/a.png",
        name: "a.png",
        ext: "png",
        kind: "image",
      });
      useStore.getState().setRecognitionMode("whole_file");
      useStore.getState().setPageOcrTexts("f1", { 1: "本埠新聞" });
    });
    const { result } = renderHook(() => useProofreadTrigger());
    await act(async () => {
      await result.current.triggerCurrent();
    });
    expect(result.current.state.error).toContain("keychain locked");
    expect(useStore.getState().jobStartClaim).toBeNull();
    expect(startProofread).not.toHaveBeenCalled();
  });

  it("aborts cleanly when the file is removed while awaiting confirmDestructive", async () => {
    let answerConfirm: (ok: boolean) => void = () => {};
    vi.mocked(confirmDestructive).mockReturnValueOnce(
      new Promise((resolve) => {
        answerConfirm = resolve;
      })
    );
    act(() => {
      useStore.getState().addFile({
        id: "f1",
        path: "/tmp/a.png",
        name: "a.png",
        ext: "png",
        kind: "image",
      });
      useStore.getState().setRecognitionMode("whole_file");
      useStore.getState().setPageOcrTexts("f1", { 1: "本埠新聞" });
      useStore.getState().setProofreadReviews("f1", {
        "page:1": {
          target: { mode: "whole_file", page: 1 },
          baseText: "本埠新聞",
          suggestions: [],
          model: "gpt-4o",
          discarded: 0,
          status: "pending",
          createdAt: 1,
        },
      });
    });
    const { result } = renderHook(() => useProofreadTrigger());
    let pending: Promise<void> | undefined;
    await act(async () => {
      pending = result.current.triggerCurrent();
      await Promise.resolve();
    });
    await act(async () => {
      useStore.getState().removeFile("f1");
      answerConfirm(true);
      await pending;
    });
    expect(startProofread).not.toHaveBeenCalled();
    expect(useStore.getState().jobStartClaim).toBeNull();
  });
});
