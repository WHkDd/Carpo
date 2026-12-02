import { useCallback, useMemo, useState } from "react";
import { useStore } from "@/store";
import { t } from "@/i18n";
import { startWholeFileOcr } from "@/lib/tauri";
import { providerSetupError } from "@/lib/ocr-profile";
import { enableNotificationsAfterUserAction } from "@/lib/desktop";
import {
  PageRangeError,
  parsePageRangePlan,
  type PageRangePlan,
} from "@/lib/page-range";
import {
  appErrorMessage,
  type WholeFileOcrRequest,
} from "@/lib/ipc-types";

export interface WholeFileTriggerState {
  /** Whether a click would be accepted, based purely on this file/range's
   *  own state: false when no file is open or the range is malformed.
   *  Does NOT check whether an OCR job slot is free — callers (e.g.
   *  `StructureRail`) additionally gate on `activeJob` themselves before
   *  wiring this into a button's `disabled`. Provider-key presence is also
   *  *not* checked here — that's an async probe done at click time. */
  ready: boolean;
  /** Most recent validation error, surfaced to the user as an inline note.
   *  Cleared by the next successful trigger. */
  error: string | null;
  /** True while we're awaiting the backend's `start_whole_file_ocr` response.
   *  Once it returns, `jobSlice` owns the in-flight state. */
  starting: boolean;
  /** Number of pages that will be OCR'd with the current range. */
  pageCount: number;
  /** Total page count of the active file (1 for images and single-page
   *  PDFs). */
  totalPages: number;
  /** Raw range input stored for the active file. Empty means all pages. */
  rangeInput: string;
  /** Effective normalized range plan. Null only when no file is open. */
  rangePlan: PageRangePlan | null;
  /** Immediate validation error for the range input. */
  rangeError: string | null;
  /** `true` if the active file is a PDF with more than one page — used by
   *  the Toolbar to decide whether to render the range chip. */
  showRange: boolean;
}

export function useWholeFileOcrTrigger() {
  const fileKind = useStore((s) => {
    if (!s.currentFileId) return null;
    return s.files.find((f) => f.id === s.currentFileId)?.kind ?? null;
  });
  const filePdfTotal = useStore((s) => {
    if (!s.currentFileId) return 0;
    return s.files.find((f) => f.id === s.currentFileId)?.pdfTotal ?? 1;
  });
  const fileLoadError = useStore((s) => {
    if (!s.currentFileId) return undefined;
    return s.files.find((f) => f.id === s.currentFileId)?.loadError;
  });
  const rangeInput = useStore((s) =>
    s.currentFileId ? s.wholeFileRange[s.currentFileId] ?? "" : ""
  );
  const startJob = useStore((s) => s.startJob);

  const totalPages = fileKind
    ? fileKind === "pdf"
      ? Math.max(1, filePdfTotal)
      : 1
    : 0;
  const rangeState = useMemo(() => {
    if (!fileKind) {
      return { plan: null, error: null };
    }
    try {
      return {
        plan: parsePageRangePlan(fileKind === "pdf" ? rangeInput : "", totalPages),
        error: null,
      };
    } catch (e) {
      return {
        plan: null,
        error: e instanceof PageRangeError ? e.message : appErrorMessage(e),
      };
    }
  }, [fileKind, rangeInput, totalPages]);
  const pages = useMemo(() => rangeState.plan?.pages ?? [], [rangeState.plan]);
  const pageCount = pages.length;

  const showRange = fileKind === "pdf" && totalPages > 1;

  // `!fileLoadError`: an unreadable file still occupies a queue slot so its
  // failure is visible, but it has no decodable page — the job runner reloads
  // through the same `load_from_disk` that already refused it. The grouped
  // trigger needs no equivalent guard: it requires drawn blocks, and there is
  // nothing to draw on.
  const ready =
    fileKind !== null && !fileLoadError && pageCount > 0 && rangeState.error === null;

  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const trigger = useCallback(async () => {
    // Claimed before the first `await` and released in a `finally` that
    // covers every early return below — see `claimJobStart` in `jobSlice`.
    const owner = useStore.getState().claimJobStart("whole_file");
    if (owner === null) {
      setError(t("trigger.jobRunning"));
      return;
    }
    try {
      const state = useStore.getState();
      const fileId = state.currentFileId;
      const file = fileId ? state.files.find((f) => f.id === fileId) ?? null : null;
      if (!fileId || !file) {
        setError(t("trigger.openFileFirst"));
        return;
      }
      if (file.loadError) {
        setError(file.loadError);
        return;
      }
      const liveTotal = file.kind === "pdf" ? Math.max(1, file.pdfTotal ?? 1) : 1;
      const liveRange = file.kind === "pdf" ? (state.wholeFileRange[fileId] ?? "") : "";
      let livePages: number[];
      try {
        livePages = parsePageRangePlan(liveRange, liveTotal).pages;
      } catch (e) {
        setError(e instanceof PageRangeError ? e.message : appErrorMessage(e));
        return;
      }
      if (livePages.length === 0) {
        setError(t("trigger.noPages"));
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
      const docState = fresh.getDocumentState(fileId);
      const newspaperName = docState.newspaperName ?? "";
      const newspaperDate = docState.newspaperDate ?? "";
      const req: WholeFileOcrRequest = {
        file_id: fileId,
        path: freshFile.path,
        kind: freshFile.kind,
        pages: livePages,
        // OCR-grade DPI is backend-derived (see `OcrProfile::ocr_dpi` in
        // Rust); kept on the wire for backward compatibility only.
        ocr_dpi: 0,
        newspaper_name: newspaperName,
        newspaper_date: newspaperDate,
      };

      setError(null);
      await enableNotificationsAfterUserAction();
      const { job_id } = await startWholeFileOcr(req);
      startJob({
        jobId: job_id,
        kind: "whole_file",
        fileId,
        newspaperName,
        newspaperDate,
        requestedPages: livePages,
        stage: { kind: "preparing_pages", total: livePages.length },
      });
    } catch (e) {
      setError(appErrorMessage(e));
    } finally {
      setStarting(false);
      useStore.getState().releaseJobStart(owner);
    }
  }, [startJob]);

  const clearError = useCallback(() => setError(null), []);

  return {
    state: {
      ready,
      error,
      starting,
      pageCount,
      totalPages,
      rangeInput,
      rangePlan: rangeState.plan,
      rangeError: rangeState.error,
      showRange,
    } satisfies WholeFileTriggerState,
    trigger,
    clearError,
  };
}
