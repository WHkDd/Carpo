import { useEffect, useCallback } from "react";
import { useStore } from "@/store";
import { isImeCommit } from "@/lib/ime";

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

function hasOpenModal(): boolean {
  return (
    typeof document !== "undefined" &&
    document.querySelector('[role="dialog"], [role="alertdialog"]') !== null
  );
}

// Window-level keyboard events fire in browse mode too, so this helper
// must guard `manualDrawMode` itself — unlike the canvas-side getActivePage
// in ImageCanvas, whose call sites are already isolated by BlockRect's
// `listening={interactive}` / useDrawBlock's own guard.
function getActiveDrawCtx() {
  const s = useStore.getState();
  if (s.recognitionMode !== "grouped") return null;
  if (!s.manualDrawMode) return null;
  const fileId = s.currentFileId;
  if (!fileId) return null;
  const file = s.files.find((f) => f.id === fileId);
  if (!file) return null;
  return { fileId, page: file.currentPage ?? 1 };
}

export interface UseKeyboardShortcutsArgs {
  onDeleteSelected: (deleteAll: boolean) => void;
  enabled?: boolean;
}

export function useKeyboardShortcuts({
  onDeleteSelected,
  enabled = true,
}: UseKeyboardShortcutsArgs) {
  const handleDelete = useCallback(
    (deleteAll: boolean) => {
      const ctx = getActiveDrawCtx();
      if (!ctx) return;
      const { fileId, page } = ctx;
      const s = useStore.getState();
      const order = s.getSelectionOrder(fileId, page);
      const editingId = s.getEditingBlockId(fileId, page);
      if (order.length === 0 && !editingId) return;
      onDeleteSelected(deleteAll);
    },
    [onDeleteSelected]
  );

  const handleUndoSelection = useCallback(() => {
    const ctx = getActiveDrawCtx();
    if (!ctx) return;
    const { fileId, page } = ctx;
    useStore.getState().popSelection(fileId, page);
  }, []);

  const handleMarkSelectionAsArticle = useCallback(() => {
    const ctx = getActiveDrawCtx();
    if (!ctx) return;
    const { fileId, page } = ctx;
    useStore.getState().markSelectionAsArticle(fileId, page);
  }, []);

  const handleNudge = useCallback((dx: number, dy: number) => {
    const ctx = getActiveDrawCtx();
    if (!ctx) return;
    const { fileId, page } = ctx;
    const s = useStore.getState();
    const order = s.getSelectionOrder(fileId, page);
    const ids = order.length > 0
      ? [...order]
      : (() => {
          const editingId = s.getEditingBlockId(fileId, page);
          return editingId ? [editingId] : [];
        })();
    if (ids.length === 0) return;
    const ps = s.getPageState(fileId, page);
    const idSet = new Set(ids);
    const updates = ps.blocks
      .filter((b) => idSet.has(b.id))
      .map((b) => ({ id: b.id, patch: { x: b.x + dx, y: b.y + dy } }));
    if (updates.length > 0) {
      s.updateBlocks(fileId, page, updates);
    }
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!enabled || e.defaultPrevented || isImeCommit(e)) return;
      if (isEditableTarget(e.target) || hasOpenModal()) return;

      // Only claim canvas draw shortcuts when manual draw mode is actually
      // active — otherwise browse-mode ⌘G (AppShell), list navigation, and
      // browser defaults would be swallowed by a no-op preventDefault.
      const ctx = getActiveDrawCtx();
      if (!ctx) return;

      // ⌘Z / Ctrl+Z
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z" && !e.shiftKey) {
        e.preventDefault();
        handleUndoSelection();
        return;
      }

      // ⌘G / Ctrl+G
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "g" && !e.shiftKey) {
        e.preventDefault();
        handleMarkSelectionAsArticle();
        return;
      }

      // Arrow keys nudge
      if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)) {
        const s = useStore.getState();
        const hasTarget =
          s.getSelectionOrder(ctx.fileId, ctx.page).length > 0 ||
          s.getEditingBlockId(ctx.fileId, ctx.page) !== null;
        if (!hasTarget) return;
        e.preventDefault();
        const step = e.shiftKey ? 8 : 1;
        let dx = 0;
        let dy = 0;
        if (e.key === "ArrowUp") dy = -step;
        if (e.key === "ArrowDown") dy = step;
        if (e.key === "ArrowLeft") dx = -step;
        if (e.key === "ArrowRight") dx = step;
        handleNudge(dx, dy);
        return;
      }

      // Escape clears the selection draft and exits grouped-block edit mode.
      if (
        e.key === "Escape" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.shiftKey
      ) {
        const s = useStore.getState();
        const hasSelection = s.getFileSelectionOrder(ctx.fileId).length > 0;
        const hasEditing = s.getEditingBlockId(ctx.fileId, ctx.page) !== null;
        if (!hasSelection && !hasEditing) return;
        e.preventDefault();
        if (hasSelection) s.clearSelection(ctx.fileId, ctx.page);
        if (hasEditing) s.setEditingBlock(ctx.fileId, null);
        return;
      }

      // Delete / Backspace: plain key deletes only the focused block;
      // Shift / Cmd / Ctrl + Delete deletes all selected blocks on this page.
      if (e.key === "Delete" || e.key === "Backspace") {
        if (e.altKey) return;
        const s = useStore.getState();
        const hasTarget =
          s.getSelectionOrder(ctx.fileId, ctx.page).length > 0 ||
          s.getEditingBlockId(ctx.fileId, ctx.page) !== null;
        if (!hasTarget) return;
        e.preventDefault();
        if (e.repeat) return;
        const deleteAll = e.shiftKey || e.metaKey || e.ctrlKey;
        handleDelete(deleteAll);
        return;
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    enabled,
    handleDelete,
    handleMarkSelectionAsArticle,
    handleUndoSelection,
    handleNudge,
  ]);
}
