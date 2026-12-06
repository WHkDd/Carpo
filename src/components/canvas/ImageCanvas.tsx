import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  Stage,
  Layer,
  Image as KImage,
  Line,
  Rect,
  Transformer,
} from "react-konva";
import { BlockRect } from "./BlockRect";
import { SelectionOrderLabel } from "./SelectionOrderLabel";
import type { Stage as KStage } from "konva/lib/Stage";
import type { KonvaEventObject } from "konva/lib/Node";
import type { Rect as KRect } from "konva/lib/shapes/Rect";
import type { Transformer as KTransformer } from "konva/lib/shapes/Transformer";
import useImage from "use-image";
import { ImageOff } from "lucide-react";
import { useStore } from "@/store";
import { useT } from "@/i18n";
import type { Block } from "@/store/pageStateSlice";
import { useElementSize } from "@/hooks/useElementSize";
import { useDialogFocus } from "@/hooks/useDialogFocus";
import { isImeCommit } from "@/lib/ime";
import { cssHsl, subscribeArticleColorTokens } from "@/lib/article-color-token";
import {
  layoutCanvasMapping,
  polygonBoundingRect,
  scaleLayoutBBox,
  scaleLayoutPolygon,
} from "@/lib/layout-document";
import { usePanZoom, type PanZoomController } from "./usePanZoom";
import { useDrawBlock } from "./useDrawBlock";
import { useKeyboardShortcuts } from "./useKeyboardShortcuts";

export type CanvasController = PanZoomController;

const CONTEXT_MENU_W = 160;
const CONTEXT_MENU_H = 80;

function newBlockId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `b_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function getActivePage(): { fileId: string; page: number } | null {
  const s = useStore.getState();
  if (!s.currentFileId) return null;
  const file = s.files.find((f) => f.id === s.currentFileId);
  if (!file) return null;
  return { fileId: file.id, page: file.currentPage ?? 1 };
}

/** Resolves the single focused block that owns the Transformer handles and is
 *  targeted by a plain Delete / Backspace press. */
export function resolveActiveBlockId(
  selectionOrder: readonly string[],
  resizeTargetId: string | null,
  editingBlockId: string | null
): string | null {
  if (editingBlockId) return editingBlockId;
  if (resizeTargetId && selectionOrder.includes(resizeTargetId)) {
    return resizeTargetId;
  }
  return selectionOrder[selectionOrder.length - 1] ?? null;
}

export const ImageCanvas = forwardRef<CanvasController, object>(
  function ImageCanvas(_props, ref) {
    const t = useT();
    const containerRef = useRef<HTMLDivElement>(null);
    const stageRef = useRef<KStage>(null);
    const { width: cw, height: ch } = useElementSize(containerRef);

    const file = useStore((s) =>
      s.currentFileId ? s.files.find((f) => f.id === s.currentFileId) ?? null : null
    );
    const payload = file?.payload ?? null;
    const manualDrawMode = useStore((s) => s.manualDrawMode);
    const addBlock = useStore((s) => s.addBlock);

    const currentPage = file?.currentPage ?? 1;
    const pageState = useStore((s) => s.getPageState(file?.id ?? "", currentPage));
    const blocks = pageState.blocks;
    const docState = useStore((s) =>
      file?.id ? s.getDocumentState(file.id) : null
    );
    const articleNumById = useMemo(() => {
      const map = new Map<string, number>();
      if (docState?.articles) {
        for (const a of docState.articles) map.set(a.id, a.num);
      }
      return map;
    }, [docState]);
    const fileSelectionOrder = useStore((s) =>
      file?.id ? s.selectionOrders[file.id] ?? null : null
    );
    const selectionOrder = useMemo(
      () =>
        (fileSelectionOrder ?? [])
          .filter((ref) => ref.page === currentPage)
          .map((ref) => ref.blockId),
      [currentPage, fileSelectionOrder]
    );
    const selectionIndexById = useMemo(() => {
      const map = new Map<string, number>();
      for (const [index, ref] of (fileSelectionOrder ?? []).entries()) {
        if (ref.page === currentPage) map.set(ref.blockId, index + 1);
      }
      return map;
    }, [currentPage, fileSelectionOrder]);
    const editingBlockId = useStore((s) =>
      file?.id ? s.getEditingBlockId(file.id, currentPage) : null
    );
    // Which layout block the right rail's block list has focus in, and that
    // page's Paddle layout. Together these drive the highlight that answers
    // "which column am I editing" without counting columns.
    const editingLayoutIndex = useStore((s) =>
      file?.id ? s.getEditingLayoutBlockIndex(file.id, currentPage) : null
    );
    const currentLayout = useStore((s) =>
      file?.id ? s.recognizedPages[file.id]?.[currentPage]?.layout ?? null : null
    );
    // The region a grouped article's proofread review points at. Already in
    // canvas pixels, and the getter hands back the *stored* rect so this
    // snapshot stays referentially stable (React #185).
    const focusedRegion = useStore((s) =>
      file?.id ? s.getFocusedRegionRect(file.id, currentPage) : null
    );
    const selectedArticleIds = useStore((s) => s.selectedArticleIds);
    const recognitionMode = useStore((s) => s.recognitionMode);
    const highlightedArticleSet = useMemo(
      () => new Set(recognitionMode === "grouped" ? selectedArticleIds : []),
      [recognitionMode, selectedArticleIds]
    );
    const isHighlighted = useCallback(
      (articleId: string | null) => {
        if (!articleId || highlightedArticleSet.size === 0) return false;
        return highlightedArticleSet.has(articleId);
      },
      [highlightedArticleSet]
    );
    const isBlockInteractive = useCallback(
      (block: Block) => {
        if (!manualDrawMode) return false;
        if (!block.articleId) return true;
        return block.id === editingBlockId || isHighlighted(block.articleId);
      },
      [editingBlockId, isHighlighted, manualDrawMode]
    );
    const selectedSet = useMemo(
      () => new Set(selectionOrder),
      [selectionOrder]
    );
    const blockById = useMemo(() => {
      const map = new Map<string, (typeof blocks)[number]>();
      for (const block of blocks) map.set(block.id, block);
      return map;
    }, [blocks]);

    // Geometry for the focused layout block, in canvas (native-pixel) space.
    // `null` whenever the mapping cannot be trusted — see
    // `layoutCanvasMapping`; a box in the wrong place is worse than none.
    const layoutHighlight = useMemo(() => {
      if (editingLayoutIndex === null || !currentLayout) return null;
      const block = currentLayout.blocks[editingLayoutIndex];
      if (!block) return null;
      const mapping = layoutCanvasMapping(currentLayout, {
        width: payload?.width ?? 0,
        height: payload?.height ?? 0,
      });
      if (!mapping) return null;
      // Vertical-script newspaper blocks are often not true rectangles, so the
      // polygon hugs the block far better where Paddle gave us one. `reveal`
      // carries the same geometry collapsed to a plain rect, which is all
      // `revealRect` accepts.
      const points = scaleLayoutPolygon(block.polygon, mapping);
      if (points) {
        return {
          points,
          rect: null,
          reveal: polygonBoundingRect(points),
        };
      }
      const rect = scaleLayoutBBox(block.bbox, mapping);
      return { points: null, rect, reveal: rect };
    }, [editingLayoutIndex, currentLayout, payload?.width, payload?.height]);

    const imageSrc = payload?.objectUrl ?? "";
    const [image, status] = useImage(imageSrc);

    const {
      pan,
      scale,
      onWheel,
      onDragEnd,
      pinchStart,
      pinchChange,
      pinchEnd,
      controller,
    } = usePanZoom({
      fileId: file?.id ?? null,
      currentPage: file?.currentPage ?? null,
      containerWidth: cw,
      containerHeight: ch,
      imageWidth: payload?.width ?? null,
      imageHeight: payload?.height ?? null,
    });

    const isReady = !!image && status === "loaded" && cw > 0 && ch > 0;

    // Bring the focused layout block into view. Driven off the computed
    // highlight geometry rather than the raw store index: the geometry is
    // what `revealRect` needs, and it re-derives when the page, the layout,
    // or the payload dimensions arrive. `revealRect` itself is a no-op for an
    // already-visible block, so this only moves the canvas when it must.
    //
    // The dependencies are the four numbers, not the memo object: editing a
    // block's text replaces the whole layout object (immer copies the mutation
    // path), so depending on identity would re-fire the reveal on every 400 ms
    // write-back and snap the canvas back to centre while the user is still
    // typing — undoing any pan they made to read the rest of a tall column.
    // Two sources, never both at once in practice: a layout block (whole-file
    // review, block list focus) or a focused region (grouped review). The
    // layout block wins if they ever collide — it is the more precise of the
    // two, and two effects racing to reveal would just jitter the canvas.
    const reveal = layoutHighlight?.reveal ?? focusedRegion ?? null;
    const revealX = reveal?.x ?? null;
    const revealY = reveal?.y ?? null;
    const revealWidth = reveal?.width ?? null;
    const revealHeight = reveal?.height ?? null;
    useEffect(() => {
      if (
        revealX === null ||
        revealY === null ||
        revealWidth === null ||
        revealHeight === null
      ) {
        return;
      }
      controller.revealRect(revealX, revealY, revealWidth, revealHeight);
    }, [revealX, revealY, revealWidth, revealHeight, controller]);

    // A file is open but there is no bitmap to draw. Two ways to get here:
    // the backend refused the file at import and said why (`loadError`), or we
    // hold an object URL the webview then failed to decode — a revoked one, or
    // a bitmap too large for it. Without this the canvas just renders nothing
    // and looks identical to "still loading", which is how a dead objectUrl
    // used to go unnoticed indefinitely.
    const loadErrorText = file?.loadError ?? null;
    const showLoadFailed =
      !!file && (!!loadErrorText || (!!payload?.objectUrl && status === "failed"));

    const blockRefs = useRef<Record<string, KRect>>({});
    const transformerRef = useRef<KTransformer>(null);
    const dragStartPos = useRef<Record<string, { x: number; y: number }>>({});

    const [ctxMenu, setCtxMenu] = useState<{
      x: number;
      y: number;
      blockId: string;
    } | null>(null);
    const ctxMenuOpenRef = useRef(false);
    ctxMenuOpenRef.current = ctxMenu !== null;
    const [deleteConfirm, setDeleteConfirm] = useState<{
      ids: string[];
    } | null>(null);
    const deleteDialogRef = useRef<HTMLDivElement>(null);
    useDialogFocus(deleteConfirm !== null, deleteDialogRef);

    useEffect(() => {
      if (!ctxMenu) return;
      const onKey = (e: KeyboardEvent) => {
        if (isImeCommit(e)) return;
        if (e.key === "Escape") {
          e.preventDefault();
          setCtxMenu(null);
        }
      };
      window.addEventListener("keydown", onKey);
      return () => window.removeEventListener("keydown", onKey);
    }, [ctxMenu]);

    useEffect(() => {
      if (!deleteConfirm) return;
      const onKey = (e: KeyboardEvent) => {
        if (isImeCommit(e)) return;
        if (e.key === "Escape") {
          e.preventDefault();
          setDeleteConfirm(null);
        }
      };
      window.addEventListener("keydown", onKey);
      return () => window.removeEventListener("keydown", onKey);
    }, [deleteConfirm]);
    const [colorVersion, setColorVersion] = useState(0);
    const [resizeTargetId, setResizeTargetId] = useState<string | null>(null);
    const resizeTargetIdRef = useRef<string | null>(null);
    resizeTargetIdRef.current = resizeTargetId;
    const pendingDeselectRef = useRef<
      | { kind: "selection"; fileId: string; page: number; blockId: string }
      | { kind: "editing"; fileId: string; page: number; blockId: string }
      | null
    >(null);
    const [isPanning, setIsPanning] = useState(false);

    useImperativeHandle(ref, () => controller, [controller]);

    useEffect(() => {
      return subscribeArticleColorTokens(() => {
        setColorVersion((version) => version + 1);
      });
    }, []);

    // Konva props take literal colour strings, so the accent tokens are
    // resolved here. `colorVersion` is referenced only to re-run this after a
    // theme change; the token cache was already cleared by the same event.
    const accent = useMemo(() => {
      void colorVersion;
      return {
        base: cssHsl("--canvas-accent"),
        strong: cssHsl("--canvas-accent-strong"),
        band: cssHsl("--canvas-accent", 0.08),
        // Layout-block highlight. A translucent wash plus an outline, and
        // deliberately *not* a dimming of everything else: in whole-file mode
        // the reader is constantly comparing a block against its neighbours to
        // work out the column order, and dimming them fights that.
        layoutFill: cssHsl("--canvas-accent", 0.12),
      };
    }, [colorVersion]);

    const performDelete = useCallback((ids: string[]) => {
      const ctx = getActivePage();
      if (!ctx || ids.length === 0) return;
      const { fileId, page } = ctx;
      const s = useStore.getState();
      s.removeBlocks(fileId, page, ids);
    }, []);

    const requestDelete = useCallback(
      (ids: string[]) => {
        const uniqueIds = Array.from(new Set(ids)).filter((id) =>
          blockById.has(id)
        );
        if (uniqueIds.length === 0) return;
        if (uniqueIds.length > 5) {
          setDeleteConfirm({ ids: uniqueIds });
          return;
        }
        performDelete(uniqueIds);
      },
      [blockById, performDelete]
    );

    const requestDeleteSelected = useCallback(
      (deleteAll: boolean) => {
        const ctx = getActivePage();
        if (!ctx) return;
        const s = useStore.getState();
        const order = [...s.getSelectionOrder(ctx.fileId, ctx.page)];
        const editingId = s.getEditingBlockId(ctx.fileId, ctx.page);
        if (deleteAll) {
          if (order.length > 0) {
            requestDelete(order);
            return;
          }
          if (editingId) {
            requestDelete([editingId]);
          }
          return;
        }
        const activeId = resolveActiveBlockId(
          order,
          resizeTargetIdRef.current,
          editingId
        );
        if (activeId) {
          requestDelete([activeId]);
        }
      },
      [requestDelete]
    );

    const contextTargetIds = useMemo(() => {
      if (!ctxMenu || !blockById.has(ctxMenu.blockId)) return [];
      return [ctxMenu.blockId];
    }, [blockById, ctxMenu]);

    // Live refs so the context-menu listener (mounted once per stage) can
    // read the latest geometry / block index without resubscribing on every
    // pan, zoom, resize, or block edit.
    const cwRef = useRef(cw);
    const chRef = useRef(ch);
    const blockByIdRef = useRef(blockById);
    useEffect(() => {
      cwRef.current = cw;
      chRef.current = ch;
      blockByIdRef.current = blockById;
    });

    const stageMounted = cw > 0 && ch > 0;
    useEffect(() => {
      if (!stageMounted) return;
      const stage = stageRef.current;
      if (!stage) return;
      const container = stage.container();
      if (!container) return;

      const onContextMenu = (e: MouseEvent) => {
        // A Konva canvas never has useful WebKit editing actions. Suppress the
        // browser menu in browse mode too, then optionally show our block menu.
        e.preventDefault();
        if (!useStore.getState().manualDrawMode) return;

        const rect = container.getBoundingClientRect();
        const stageX = e.clientX - rect.left;
        const stageY = e.clientY - rect.top;
        const shape = stage.getIntersection({ x: stageX, y: stageY });
        if (!shape) return;

        const blockId = shape.id();
        if (!blockId || !blockByIdRef.current.has(blockId)) return;

        setCtxMenu({
          x: Math.min(stageX, Math.max(0, cwRef.current - CONTEXT_MENU_W)),
          y: Math.min(stageY, Math.max(0, chRef.current - CONTEXT_MENU_H)),
          blockId,
        });
      };

      const onClick = () => setCtxMenu(null);

      const onGestureStart = (e: Event) => {
        e.preventDefault();
        pinchStart();
      };
      const onGestureChange = (e: Event) => {
        e.preventDefault();
        // WebKit-only event, absent from TypeScript's DOM lib.
        const gesture = e as Event & {
          scale: number;
          clientX: number;
          clientY: number;
        };
        const rect = container.getBoundingClientRect();
        pinchChange(gesture.scale, {
          x: gesture.clientX - rect.left,
          y: gesture.clientY - rect.top,
        });
      };

      container.addEventListener("contextmenu", onContextMenu);
      window.addEventListener("click", onClick);
      // Only the start is scoped to the canvas. Change and end are on window so
      // a pinch that drifts off the canvas still finishes — a lost end would
      // leave the wheel guard in usePanZoom stuck on.
      container.addEventListener("gesturestart", onGestureStart);
      window.addEventListener("gesturechange", onGestureChange);
      window.addEventListener("gestureend", pinchEnd);
      return () => {
        container.removeEventListener("contextmenu", onContextMenu);
        window.removeEventListener("click", onClick);
        container.removeEventListener("gesturestart", onGestureStart);
        window.removeEventListener("gesturechange", onGestureChange);
        window.removeEventListener("gestureend", pinchEnd);
        pinchEnd();
      };
    }, [stageMounted, pinchStart, pinchChange, pinchEnd]);

    const handleCtxDelete = useCallback(() => {
      requestDelete(contextTargetIds);
      setCtxMenu(null);
    }, [contextTargetIds, requestDelete]);

    const registerBlockRef = useCallback((id: string, node: KRect | null) => {
      if (node) blockRefs.current[id] = node;
      else delete blockRefs.current[id];
    }, []);

    useEffect(() => {
      if (!manualDrawMode || editingBlockId) {
        setResizeTargetId(null);
        return;
      }
      if (selectionOrder.length === 0) {
        setResizeTargetId(null);
        return;
      }
      setResizeTargetId((current) =>
        current && selectionOrder.includes(current)
          ? current
          : selectionOrder[selectionOrder.length - 1]!
      );
    }, [editingBlockId, manualDrawMode, selectionOrder]);

    useEffect(() => {
      const transformer = transformerRef.current;
      if (!transformer) return;
      if (!manualDrawMode) {
        transformer.nodes([]);
        transformer.getLayer()?.batchDraw();
        return;
      }
      const targetId = resolveActiveBlockId(
        selectionOrder,
        resizeTargetId,
        editingBlockId
      );
      const node = targetId ? blockRefs.current[targetId] : null;
      const nodes = node ? [node] : [];
      transformer.nodes(nodes);
      transformer.getLayer()?.batchDraw();
    }, [selectionOrder, manualDrawMode, editingBlockId, resizeTargetId, stageMounted]);

    const handleBlockMouseDown = useCallback(
      (e: KonvaEventObject<MouseEvent>) => {
        e.cancelBubble = true;
        pendingDeselectRef.current = null;
        if (e.evt.button !== 0) return;
        if (ctxMenuOpenRef.current) {
          setCtxMenu(null);
          return;
        }
        const blockId = e.target.id();
        if (!blockId) return;
        const ctx = getActivePage();
        if (!ctx) return;
        const { fileId, page } = ctx;
        const s = useStore.getState();
        const ps = s.getPageState(fileId, page);
        const block = ps.blocks.find((b) => b.id === blockId);
        if (!block) return;
        const isMulti = e.evt.shiftKey || e.evt.ctrlKey || e.evt.metaKey;

        if (block.articleId) {
          // Grouped blocks enter "edit mode" only — they never join the
          // selection draft, so their article identity is preserved across
          // resize/drag and Mark-as-Article never strips them.
          if (isMulti) return;
          if (s.getEditingBlockId(fileId, page) === blockId) {
            pendingDeselectRef.current = {
              kind: "editing",
              fileId,
              page,
              blockId,
            };
            return;
          }
          s.clearSelection(fileId, page);
          s.setEditingBlock(fileId, { page, blockId });
          resizeTargetIdRef.current = null;
          setResizeTargetId(null);
          return;
        }

        // Ungrouped block: existing selection flow, but exit any prior edit.
        s.setEditingBlock(fileId, null);
        const order = s.getSelectionOrder(fileId, page);
        const already = order.includes(blockId);

        if (isMulti) {
          if (already) {
            s.removeFromSelection(fileId, page, blockId);
            if (resizeTargetIdRef.current === blockId) {
              resizeTargetIdRef.current = null;
            }
            setResizeTargetId((cur) => (cur === blockId ? null : cur));
          } else {
            s.pushSelection(fileId, page, blockId);
            resizeTargetIdRef.current = blockId;
            setResizeTargetId(blockId);
          }
          return;
        }

        if (!already) {
          s.pushSelection(fileId, page, blockId);
          resizeTargetIdRef.current = blockId;
          setResizeTargetId(blockId);
          return;
        }

        // Already selected, no modifier key: first click on a non-focused block
        // moves the Transformer focus to it (for resize/rotate/single delete);
        // clicking the already-focused block without dragging deselects it on
        // click, while dragging cancels the pending deselect so group drag
        // keeps working from any member.
        const activeId = resolveActiveBlockId(
          order,
          resizeTargetIdRef.current,
          null
        );
        if (activeId === blockId) {
          pendingDeselectRef.current = {
            kind: "selection",
            fileId,
            page,
            blockId,
          };
        } else {
          resizeTargetIdRef.current = blockId;
          setResizeTargetId(blockId);
        }
      },
      []
    );

    const handleBlockClick = useCallback((e: KonvaEventObject<MouseEvent>) => {
      e.cancelBubble = true;
      const pending = pendingDeselectRef.current;
      pendingDeselectRef.current = null;
      if (!pending || e.evt.button !== 0) return;
      const blockId = e.target.id();
      if (blockId !== pending.blockId) return;
      const ctx = getActivePage();
      if (!ctx || ctx.fileId !== pending.fileId || ctx.page !== pending.page) {
        return;
      }
      const s = useStore.getState();
      if (pending.kind === "editing") {
        if (s.getEditingBlockId(ctx.fileId, ctx.page) === blockId) {
          s.setEditingBlock(ctx.fileId, null);
        }
        return;
      }
      s.removeFromSelection(ctx.fileId, ctx.page, blockId);
      if (resizeTargetIdRef.current === blockId) {
        resizeTargetIdRef.current = null;
      }
      setResizeTargetId((cur) => (cur === blockId ? null : cur));
    }, []);

    const handleBlockTransformEnd = useCallback((e: KonvaEventObject<Event>) => {
      const ctx = getActivePage();
      if (!ctx) return;
      const node = e.target as KRect;
      const blockId = node.id();
      if (!blockId) return;
      // The node sits at the box centre (see BlockRect), and the Transformer
      // scales around that local point, so the centre stays at `node.x/y`.
      const w = node.width() * node.scaleX();
      const h = node.height() * node.scaleY();
      const rotation = ((((node.rotation() + 180) % 360) + 360) % 360) - 180;
      useStore.getState().updateBlock(ctx.fileId, ctx.page, blockId, {
        x: node.x() - w / 2,
        y: node.y() - h / 2,
        w,
        h,
        rotation: Math.abs(rotation) < 1e-3 ? 0 : rotation,
      });
      node.scaleX(1);
      node.scaleY(1);
    }, []);

    const handleBlockDragStart = useCallback((e: KonvaEventObject<DragEvent>) => {
      pendingDeselectRef.current = null;
      const ctx = getActivePage();
      if (!ctx) return;
      const blockId = (e.target as KRect).id();
      const order = useStore.getState().getSelectionOrder(ctx.fileId, ctx.page);
      if (!order.includes(blockId)) return;
      dragStartPos.current = {};
      order.forEach((id) => {
        const node = blockRefs.current[id];
        if (node) dragStartPos.current[id] = { x: node.x(), y: node.y() };
      });
    }, []);

    const handleBlockDragMove = useCallback((e: KonvaEventObject<DragEvent>) => {
      const ctx = getActivePage();
      if (!ctx) return;
      const dragged = e.target as KRect;
      const blockId = dragged.id();
      const start = dragStartPos.current[blockId];
      if (!start) return;
      const dx = dragged.x() - start.x;
      const dy = dragged.y() - start.y;
      const order = useStore.getState().getSelectionOrder(ctx.fileId, ctx.page);
      order.forEach((id) => {
        if (id === blockId) return;
        const node = blockRefs.current[id];
        const sp = dragStartPos.current[id];
        if (!node || !sp) return;
        node.x(sp.x + dx);
        node.y(sp.y + dy);
      });
    }, []);

    const handleBlockDragEnd = useCallback((e: KonvaEventObject<DragEvent>) => {
      const ctx = getActivePage();
      if (!ctx) return;
      const node = e.target as KRect;
      const blockId = node.id();
      const order = useStore.getState().getSelectionOrder(ctx.fileId, ctx.page);
      if (!order.includes(blockId)) {
        // Single-block edit drag (e.g. a grouped block being repositioned).
        useStore.getState().updateBlock(ctx.fileId, ctx.page, blockId, {
          x: node.x() - node.offsetX(),
          y: node.y() - node.offsetY(),
        });
        dragStartPos.current = {};
        return;
      }
      const updates: Array<{ id: string; patch: { x: number; y: number } }> = [];
      order.forEach((id) => {
        const peer = blockRefs.current[id];
        if (!peer) return;
        updates.push({
          id,
          patch: { x: peer.x() - peer.offsetX(), y: peer.y() - peer.offsetY() },
        });
      });
      if (updates.length > 0) {
        useStore.getState().updateBlocks(ctx.fileId, ctx.page, updates);
      }
      dragStartPos.current = {};
    }, []);

    const { drawState, handlers: drawHandlers } = useDrawBlock({
      stageRef,
      manualDrawMode,
      resetKey: `${file?.id ?? ""}:${currentPage}`,
      onBlockCreated: ({ x, y, w, h }) => {
        if (!file) return;
        const page = file.currentPage ?? 1;
        const id = newBlockId();
        addBlock(file.id, page, {
          id,
          x,
          y,
          w,
          h,
          articleId: null,
          articleOrder: null,
        });
        useStore.getState().setEditingBlock(file.id, null);
        useStore.getState().pushSelection(file.id, page, id);
        resizeTargetIdRef.current = id;
        setResizeTargetId(id);
      },
    });
    const {
      onMouseDown: onDrawMouseDown,
      onMouseMove: onDrawMouseMove,
      onMouseUp: onDrawMouseUp,
    } = drawHandlers;

    useKeyboardShortcuts({
      enabled: !deleteConfirm && !ctxMenu && drawState.kind !== "drawing",
      onDeleteSelected: requestDeleteSelected,
    });

    const onStageMouseDown = useCallback(
      (e: KonvaEventObject<MouseEvent>) => {
        pendingDeselectRef.current = null;
        if (ctxMenuOpenRef.current) {
          setCtxMenu(null);
          return;
        }
        // Clicking the empty canvas exits "edit mode" so the Transformer
        // handles around a previously-edited grouped block don't block the
        // user from drawing a new rubber-band selection nearby.
        if (e.target === e.target.getStage()) {
          const s = useStore.getState();
          if (s.manualDrawMode && s.currentFileId) {
            s.setEditingBlock(s.currentFileId, null);
          }
        }
        onDrawMouseDown(e);
      },
      [onDrawMouseDown]
    );

    const onStageDragStart = useCallback((e: KonvaEventObject<DragEvent>) => {
      if (e.target === e.target.getStage()) setIsPanning(true);
    }, []);

    const onStageDragEnd = useCallback(
      (e: KonvaEventObject<DragEvent>) => {
        if (e.target === e.target.getStage()) setIsPanning(false);
        onDragEnd(e);
      },
      [onDragEnd]
    );

    useEffect(() => {
      if (!isReady || manualDrawMode) setIsPanning(false);
    }, [isReady, manualDrawMode]);

    const rubberBand =
      drawState.kind === "drawing"
        ? {
            x: Math.min(drawState.startX, drawState.curX),
            y: Math.min(drawState.startY, drawState.curY),
            w: Math.abs(drawState.curX - drawState.startX),
            h: Math.abs(drawState.curY - drawState.startY),
          }
        : null;

    return (
      <div
        ref={containerRef}
        className="absolute inset-0 overflow-hidden"
      >
        {cw > 0 && ch > 0 && (
          <Stage
            ref={stageRef}
            width={cw}
            height={ch}
            x={pan.x}
            y={pan.y}
            scaleX={scale}
            scaleY={scale}
            draggable={isReady && !manualDrawMode}
            onWheel={onWheel}
            onDragStart={onStageDragStart}
            onDragEnd={onStageDragEnd}
            onMouseDown={onStageMouseDown}
            onMouseMove={onDrawMouseMove}
            onMouseUp={onDrawMouseUp}
            style={{
              cursor: manualDrawMode
                ? "crosshair"
                : isReady
                  ? isPanning
                    ? "grabbing"
                    : "grab"
                  : "default",
            }}
          >
            <Layer listening={false}>
              {/* Sized from the payload, not the bitmap's intrinsic size: the
                  backend clamps very large previews (see
                  `pdf::clamp_preview_dimensions`) while still reporting native
                  dimensions, because block rects are stored in native pixel
                  coordinates. Letting Konva infer the size would shrink the
                  image out from under every saved block. */}
              {isReady && (
                <KImage
                  image={image}
                  width={payload?.width ?? image.width}
                  height={payload?.height ?? image.height}
                />
              )}
            </Layer>
            <Layer>
              {blocks.map((block) => (
                <BlockRect
                  key={block.id}
                  block={block}
                  isSelected={manualDrawMode && selectedSet.has(block.id)}
                  isEditing={manualDrawMode && block.id === editingBlockId}
                  scale={scale}
                  interactive={isBlockInteractive(block)}
                  articleNum={
                    block.articleId ? articleNumById.get(block.articleId) : undefined
                  }
                  isHighlighted={isHighlighted(block.articleId)}
                  colorVersion={colorVersion}
                  registerRef={registerBlockRef}
                  onMouseDown={handleBlockMouseDown}
                  onClick={handleBlockClick}
                  onTransformEnd={handleBlockTransformEnd}
                  onDragStart={handleBlockDragStart}
                  onDragMove={handleBlockDragMove}
                  onDragEnd={handleBlockDragEnd}
                />
              ))}
              {manualDrawMode && (
                <Transformer
                  ref={transformerRef}
                  // Fine rotation for slightly tilted scans; snaps back to
                  // level within 1° so an untilted box stays exactly 0.
                  rotateEnabled
                  rotationSnaps={[0]}
                  rotationSnapTolerance={1}
                  keepRatio={false}
                  flipEnabled={false}
                  borderStroke={accent.strong}
                  anchorFill={accent.strong}
                  // Not a token: the anchor outline has to stay light in both
                  // themes to separate the handle from the accent fill.
                  anchorStroke="#ffffff"
                  anchorSize={8}
                  boundBoxFunc={(oldBox, newBox) => {
                    const MIN = 16;
                    if (Math.abs(newBox.width) < MIN || Math.abs(newBox.height) < MIN) {
                      return oldBox;
                    }
                    return newBox;
                  }}
                />
              )}
            </Layer>
            <Layer listening={false}>
              {/* Stroke width is divided by the scale, like the rubber band
                  below, so the outline keeps the same apparent thickness at
                  every zoom level. No animation: this tracks keyboard focus,
                  and Tab held down would smear any transition. */}
              {layoutHighlight?.points && (
                <Line
                  points={layoutHighlight.points}
                  closed
                  stroke={accent.strong}
                  strokeWidth={2 / scale}
                  fill={accent.layoutFill}
                  listening={false}
                />
              )}
              {layoutHighlight?.rect && (
                <Rect
                  x={layoutHighlight.rect.x}
                  y={layoutHighlight.rect.y}
                  width={layoutHighlight.rect.width}
                  height={layoutHighlight.rect.height}
                  stroke={accent.strong}
                  strokeWidth={2 / scale}
                  fill={accent.layoutFill}
                  listening={false}
                />
              )}
              {focusedRegion && !layoutHighlight && (
                <Rect
                  x={focusedRegion.x}
                  y={focusedRegion.y}
                  width={focusedRegion.width}
                  height={focusedRegion.height}
                  stroke={accent.strong}
                  strokeWidth={2 / scale}
                  fill={accent.layoutFill}
                  listening={false}
                />
              )}
              {rubberBand && (
                <Rect
                  x={rubberBand.x}
                  y={rubberBand.y}
                  width={rubberBand.w}
                  height={rubberBand.h}
                  stroke={accent.base}
                  strokeWidth={1 / scale}
                  dash={[6 / scale, 4 / scale]}
                  fill={accent.band}
                  listening={false}
                />
              )}
              {manualDrawMode &&
                selectionOrder.map((blockId) => {
                  const block = blockById.get(blockId);
                  if (!block) return null;
                  const order = selectionIndexById.get(blockId) ?? 0;
                  if (order <= 0) return null;
                  return (
                    <SelectionOrderLabel
                      key={`label-${blockId}`}
                      x={block.x}
                      y={block.y}
                      order={order}
                      scale={scale}
                      colorVersion={colorVersion}
                    />
                  );
                })}
              {highlightedArticleSet.size > 0 &&
                blocks.map((block) => {
                  if (
                    !block.articleId ||
                    !highlightedArticleSet.has(block.articleId) ||
                    block.articleOrder == null
                  ) {
                    return null;
                  }
                  return (
                    <SelectionOrderLabel
                      key={`article-label-${block.id}`}
                      x={block.x}
                      y={block.y}
                      order={block.articleOrder}
                      scale={scale}
                      colorVersion={colorVersion}
                    />
                  );
                })}
            </Layer>
          </Stage>
        )}

        {ctxMenu && (
          <div
            className="absolute z-50 min-w-[160px] overflow-hidden rounded-md border bg-popover py-1 text-popover-foreground shadow-lg"
            style={{
              left: ctxMenu.x,
              top: ctxMenu.y,
              borderColor: "hsl(var(--border))",
            }}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className="block w-full px-3 py-1.5 text-left text-sm text-destructive hover:bg-surface-2"
              onClick={handleCtxDelete}
            >
              {t("canvas.deleteBlocks")}
            </button>
          </div>
        )}

        {deleteConfirm &&
          createPortal(
            <div
              className="app-chrome fixed inset-0 z-[60] grid place-items-center bg-black/35 dark:bg-black/55"
              role="presentation"
              onMouseDown={() => setDeleteConfirm(null)}
            >
              <div
                ref={deleteDialogRef}
                role="alertdialog"
                aria-modal="true"
                aria-labelledby="delete-blocks-title"
                aria-describedby="delete-blocks-desc"
                className="w-[320px] rounded-md border border-border bg-popover p-4 shadow-xl"
                onMouseDown={(e) => e.stopPropagation()}
              >
                <div
                  id="delete-blocks-title"
                  className="text-sm font-semibold text-foreground"
                >
                  {t("canvas.deleteConfirmTitle")}
                </div>
                <div
                  id="delete-blocks-desc"
                  className="mt-2 text-sm text-foreground-muted"
                >
                  {t("canvas.deleteConfirmBody", {
                    count: deleteConfirm.ids.length,
                  })}
                </div>
                <div className="mt-4 flex justify-end gap-2">
                  <button
                    type="button"
                    className="rounded-md border px-3 py-1.5 text-sm text-foreground hover:bg-surface-2"
                    onClick={() => setDeleteConfirm(null)}
                  >
                    {t("common.cancel")}
                  </button>
                  <button
                    type="button"
                    className="rounded-md bg-destructive px-3 py-1.5 text-sm text-destructive-foreground hover:opacity-90"
                    autoFocus
                    onClick={() => {
                      performDelete(deleteConfirm.ids);
                      setDeleteConfirm(null);
                    }}
                  >
                    {t("common.delete")}
                  </button>
                </div>
              </div>
            </div>,
            document.body
          )}

        {showLoadFailed && (
          <div
            className="pointer-events-none absolute inset-0 grid place-items-center"
            role="alert"
          >
            <div className="flex max-w-md flex-col items-center gap-3 px-8 text-center text-foreground-subtle">
              <ImageOff className="h-9 w-9 opacity-60" strokeWidth={1.4} />
              <div className="text-sm">{t("canvas.previewFailed")}</div>
              {/* The backend's own wording. For a DNG this is the sentence that
                  tells the user what to re-export, so it is worth the space. */}
              {loadErrorText && (
                <div className="text-xs leading-relaxed opacity-80">
                  {loadErrorText}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }
);
