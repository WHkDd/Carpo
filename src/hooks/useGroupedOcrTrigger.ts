import { useCallback, useMemo, useState } from "react";
import { useStore } from "@/store";
import { t } from "@/i18n";
import { pageKey, type DocumentState, type PageState } from "@/store/pageStateSlice";
import { startGroupedOcr } from "@/lib/tauri";
import { ACTIVE_PREVIEW_DPI, providerSetupError } from "@/lib/ocr-profile";
import { enableNotificationsAfterUserAction } from "@/lib/desktop";
import {
  appErrorMessage,
  type ArticleOcrPlan,
  type BlockRef,
  type GroupedOcrRequest,
} from "@/lib/ipc-types";

/** Identity of the region an article was recognized from: every block's
 *  page, reading order and rect. Two plans with equal keys would OCR the
 *  same pixels; the title is deliberately not part of it. */
export function articleRegionKey(article: ArticleOcrPlan): string {
  return article.blocks
    .map(
      (b) =>
        `${b.page}:${b.order}:${b.rect.x},${b.rect.y},${b.rect.width},${b.rect.height}`
    )
    .join(";");
}

/** Resolves an article selection into the wire plan, block rects included.
 *  Fails on the first article whose block vanished or that has no blocks —
 *  sending it would OCR a different region than the user sees. Shared with
 *  the background batch runner, which plans files other than the current
 *  one. */
export function buildArticlePlans(
  fileId: string,
  docState: DocumentState,
  pageStates: Record<string, PageState>,
  include: (articleId: string) => boolean
): { articles: ArticleOcrPlan[] } | { error: string } {
  const articles: ArticleOcrPlan[] = [];
  for (const art of docState.articles) {
    if (!include(art.id)) continue;
    const blocks: BlockRef[] = [];
    for (const ref of art.blockRefs) {
      const ps = pageStates[pageKey(fileId, ref.page)];
      const block = ps?.blocks.find((b) => b.id === ref.blockId);
      if (!block) {
        return {
          error: t("trigger.blockMissing", {
            num: art.num,
            blockId: ref.blockId,
            page: ref.page,
          }),
        };
      }
      blocks.push({
        page: ref.page,
        block_id: ref.blockId,
        rect: {
          x: block.x,
          y: block.y,
          width: block.w,
          height: block.h,
          rotation: block.rotation ?? 0,
        },
        order: ref.order,
      });
    }
    if (blocks.length === 0) {
      return { error: t("trigger.articleNoBlocks", { num: art.num }) };
    }
    articles.push({ id: art.id, title: art.title, num: art.num, blocks });
  }
  return { articles };
}

export interface TriggerState {
  /** True iff there is a current file, at least one article exists, and at
   *  least one article is currently selected. The provider's key presence is
   *  checked at click time only (cheap, but async). */
  ready: boolean;
  /** Most recent validation error, surfaced to the user as a transient banner.
   *  Cleared by the next successful trigger. */
  error: string | null;
  /** True while we're awaiting the backend's `start_grouped_ocr` response.
   *  Once it returns, jobSlice owns the in-flight state. */
  starting: boolean;
  /** How many articles are currently selected — used by the action bar to
   *  label the button. */
  selectedCount: number;
  /** Total articles in the document. */
  totalCount: number;
}

export function useGroupedOcrTrigger() {
  const currentFileId = useStore((s) => s.currentFileId);
  const hasUsableFile = useStore((s) => {
    if (!s.currentFileId) return false;
    const f = s.files.find((entry) => entry.id === s.currentFileId);
    return !!f && !f.loadError;
  });
  const docState = useStore((s) =>
    s.currentFileId ? s.getDocumentState(s.currentFileId) : null
  );
  const selectedArticleIds = useStore((s) => s.selectedArticleIds);
  const startJob = useStore((s) => s.startJob);
  const setRecognitionMode = useStore((s) => s.setRecognitionMode);

  const selectedSet = useMemo(
    () => new Set(selectedArticleIds),
    [selectedArticleIds]
  );

  const totalCount = docState?.articles.length ?? 0;
  // Only articles that exist in the doc count toward "selected"; stale ids
  // (e.g. an article got removed mid-selection) are silently ignored.
  const selectedCount = docState
    ? docState.articles.filter((a) => selectedSet.has(a.id)).length
    : 0;

  const ready = (() => {
    if (!currentFileId || !hasUsableFile || !docState) return false;
    if (totalCount === 0) return false;
    if (selectedCount === 0) return false;
    // All selected articles must have at least one block to OCR.
    return docState.articles
      .filter((a) => selectedSet.has(a.id))
      .every((a) => a.blockRefs.length > 0);
  })();

  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const trigger = useCallback(async () => {
    // Claimed before the first `await` and released in a `finally` that
    // covers every early return below — see `claimJobStart` in `jobSlice`.
    const owner = useStore.getState().claimJobStart("grouped_ocr");
    if (owner === null) {
      setError(t("trigger.jobRunning"));
      return;
    }
    try {
      const state = useStore.getState();
      const fileId = state.currentFileId;
      const file = fileId ? state.files.find((f) => f.id === fileId) ?? null : null;
      const liveDoc = fileId ? state.getDocumentState(fileId) : null;
      if (!fileId || !file || !liveDoc) return;
      if (file.loadError) {
        setError(file.loadError);
        return;
      }
      const liveSelectedSet = new Set(state.selectedArticleIds);
      if (liveSelectedSet.size === 0) {
        setError(t("trigger.selectArticles"));
        return;
      }
      setStarting(true);
      const setupError = await providerSetupError(state.settings);
      if (setupError) {
        setError(setupError);
        return;
      }

      const fresh = useStore.getState();
      const freshFile = fresh.files.find((f) => f.id === fileId);
      if (!freshFile) {
        setError(t("batch.removed"));
        return;
      }
      const freshDoc = fresh.getDocumentState(fileId);
      const plans = buildArticlePlans(
        fileId,
        freshDoc,
        fresh.pageStates,
        (id) => liveSelectedSet.has(id)
      );
      if ("error" in plans) {
        setError(plans.error);
        return;
      }
      const articles = plans.articles;

      if (articles.length === 0) {
        setError(t("trigger.articlesGone"));
        return;
      }

      const req: GroupedOcrRequest = {
        file_id: fileId,
        path: freshFile.path,
        kind: freshFile.kind,
        preview_dpi: freshFile.kind === "pdf" ? ACTIVE_PREVIEW_DPI : 0,
        // OCR-grade DPI is derived backend-side from `settings.ocr_profile`
        // (see `OcrProfile::ocr_dpi` in Rust). The field is kept on the wire
        // for backward compatibility but the value is ignored.
        ocr_dpi: 0,
        articles,
        newspaper_name: freshDoc.newspaperName,
        newspaper_date: freshDoc.newspaperDate,
      };

      setError(null);
      setRecognitionMode("grouped");
      await enableNotificationsAfterUserAction();
      const { job_id } = await startGroupedOcr(req);
      startJob({
        jobId: job_id,
        kind: "grouped_ocr",
        fileId,
        newspaperName: freshDoc.newspaperName,
        newspaperDate: freshDoc.newspaperDate,
        requestedArticles: articles.map((a) => ({
          id: a.id,
          title: a.title,
          region: articleRegionKey(a),
        })),
        stage: { kind: "preparing_articles", total: articles.length },
      });
    } catch (e) {
      setError(appErrorMessage(e));
    } finally {
      setStarting(false);
      useStore.getState().releaseJobStart(owner);
    }
  }, [startJob, setRecognitionMode]);

  const clearError = useCallback(() => setError(null), []);

  return {
    state: {
      ready,
      error,
      starting,
      selectedCount,
      totalCount,
    } satisfies TriggerState,
    trigger,
    clearError,
  };
}
