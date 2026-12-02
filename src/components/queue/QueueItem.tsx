import { forwardRef, memo, useMemo } from "react";
import {
  Check,
  FileText,
  FileImage,
  FileWarning,
  Star,
  ScanLine,
  LoaderCircle,
  TriangleAlert,
  ListChecks,
  BadgeCheck,
  CircleDashed,
} from "lucide-react";
import type { FileEntry } from "@/lib/ipc-types";
import { ACTIVE_ROW, cn } from "@/lib/utils";
import { useStore } from "@/store";
import type { RecognizedPage } from "@/store/jobSlice";
import type { ProofreadReview } from "@/lib/proofread";
import { isOcrFailureText } from "@/lib/batch-export";
import { useT } from "@/i18n";
import type { SearchRange } from "@/lib/queue-search";

/** Stable fallback: a fresh `[]` per call would re-render (zustand v5
 *  compares selector results by reference). */
const NO_TAGS: string[] = [];
const MAX_VISIBLE_TAGS = 2;

function countRecognizedPages(
  pages: Record<number, RecognizedPage> | undefined,
  pageTexts: Record<number, string> | undefined,
): number {
  let count = 0;
  if (pages) {
    for (const page of Object.values(pages)) {
      if (
        page.status === "done" &&
        (page.text.trim() || (!page.textEdited && page.layout))
      ) {
        count += 1;
      }
    }
  }
  if (pageTexts) {
    for (const [pageKey, text] of Object.entries(pageTexts)) {
      if (!pages?.[Number(pageKey)] && text.trim() && !isOcrFailureText(text)) {
        count += 1;
      }
    }
  }
  return count;
}

const STATUS_ICONS = {
  processing: LoaderCircle,
  failed: TriangleAlert,
  reviewPending: ListChecks,
  reviewed: BadgeCheck,
  partial: CircleDashed,
};

/** Result modes coexist; processing/review status occupies one separate slot.
 *  Subscribes only to per-file references and scalar flags so unrelated store
 *  writes (60fps pan/zoom `setFileView`, other files' OCR) do O(1) reference
 *  checks with zero per-frame allocations. */
const QueueResultStatus = memo(function QueueResultStatus({
  file,
}: {
  file: FileEntry;
}) {
  const t = useT();
  const pages = useStore((s) => s.recognizedPages[file.id]);
  const pageTexts = useStore((s) => s.pageOcrTexts[file.id]);
  const articleTexts = useStore((s) => s.articleOcrTexts[file.id]);
  const reviews = useStore((s) => s.proofreadReviews[file.id]);
  const activeJobStatus = useStore((s) =>
    s.activeJob?.fileId === file.id ? s.activeJob.status : null,
  );
  const startClaimed = useStore((s) => s.jobStartClaimFileId === file.id);
  const batchRunning = useStore((s) => {
    const batch = s.batchExport;
    if (!batch || (batch.status !== "running" && batch.status !== "cancelling")) {
      return false;
    }
    return batch.items.some(
      (item) => item.fileId === file.id && item.status === "running",
    );
  });

  const { wholeFile, grouped, status } = useMemo(() => {
    if (file.loadError) {
      return { wholeFile: false, grouped: false, status: null as keyof typeof STATUS_ICONS | null };
    }
    const recCount = countRecognizedPages(pages, pageTexts);
    const hasWholeFile = recCount > 0;
    const articleValues = articleTexts ? Object.values(articleTexts) : [];
    const hasGrouped = articleValues.some(
      (text) => text.trim() && !isOcrFailureText(text),
    );
    let nextStatus: keyof typeof STATUS_ICONS | null = null;
    if (
      activeJobStatus === "running" ||
      activeJobStatus === "cancelling" ||
      startClaimed ||
      batchRunning
    ) {
      nextStatus = "processing";
    } else {
      const pageList = pages ? Object.values(pages) : [];
      const reviewList: ProofreadReview[] = reviews ? Object.values(reviews) : [];
      if (
        activeJobStatus === "error" ||
        pageList.some((page) => page.status === "failed") ||
        reviewList.some((review) => review.error) ||
        articleValues.some(isOcrFailureText)
      ) {
        nextStatus = "failed";
      } else if (reviewList.length > 0) {
        nextStatus = reviewList.some(
          (review) =>
            review.discarded > 0 ||
            (review.appliedConflictSkipped ?? 0) > 0 ||
            (review.status === "pending" && review.suggestions.length > 0),
        )
          ? "reviewPending"
          : "reviewed";
      } else if (
        recCount > 0 &&
        recCount < (file.kind === "pdf" ? (file.pdfTotal ?? 1) : 1)
      ) {
        nextStatus = "partial";
      }
    }
    return { wholeFile: hasWholeFile, grouped: hasGrouped, status: nextStatus };
  }, [
    file.loadError,
    file.kind,
    file.pdfTotal,
    pages,
    pageTexts,
    articleTexts,
    reviews,
    activeJobStatus,
    startClaimed,
    batchRunning,
  ]);

  const Icon = status ? STATUS_ICONS[status] : null;
  return (
    <span className="flex shrink-0 items-center gap-1 text-foreground-subtle">
      {wholeFile && (
        <FileText
          role="img"
          aria-label={t("queue.result.wholeFile")}
          className="h-3 w-3"
        >
          <title>{t("queue.result.wholeFile")}</title>
        </FileText>
      )}
      {grouped && (
        <ScanLine
          role="img"
          aria-label={t("queue.result.grouped")}
          className="h-3 w-3"
        >
          <title>{t("queue.result.grouped")}</title>
        </ScanLine>
      )}
      {Icon && status && (
        <Icon
          role="img"
          aria-label={t(`queue.status.${status}`)}
          className={cn(
            "h-3 w-3",
            status === "processing" &&
              "animate-spin motion-reduce:animate-none",
            status === "failed" && "text-destructive",
          )}
        >
          <title>{t(`queue.status.${status}`)}</title>
        </Icon>
      )}
    </span>
  );
});

interface QueueItemProps {
  entry: FileEntry;
  active: boolean;
  /** Roving tabindex: exactly one row in the list is tabbable at a time, so
   *  the whole queue costs one Tab press to reach and is then traversed with
   *  the arrow keys — the platform's list model, not a form's. */
  tabbable: boolean;
  onSelect: (id: string, event: React.MouseEvent<HTMLDivElement>) => void;
  nameRanges?: SearchRange[];
  newspaperRanges?: SearchRange[];
  /** Batch-export selection mode: defined → the icon slot shows a checkbox
   *  in this state. The checkbox toggles via `onToggleCheck`; the rest of
   *  the row still opens the file, so dates can be filled in one by one
   *  without leaving the selection. */
  checked?: boolean;
  onToggleCheck?: (id: string) => void;
}

/** Focus styling shared by both densities and by the row commands.
 *  `focus-visible` only, so a mouse click doesn't leave a ring behind but
 *  keyboard navigation is never invisible. */
const CELL_FOCUS =
  "focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";

export const QueueItem = memo(
  forwardRef<HTMLDivElement, QueueItemProps>(function QueueItem(
    {
      entry,
      active,
      tabbable,
      onSelect,
      checked,
      onToggleCheck,
      nameRanges,
      newspaperRanges,
    },
    ref,
  ) {
    const t = useT();
    const tags = useStore((s) => s.documentStates[entry.id]?.tags ?? NO_TAGS);
    const newspaper = useStore(
      (s) => s.documentStates[entry.id]?.newspaperName ?? "",
    );
    const failed = !!entry.loadError;
    const Icon = failed
      ? FileWarning
      : entry.kind === "pdf"
        ? FileText
        : FileImage;
    const meta = failed ? t("queue.loadFailed") : entry.ext.toUpperCase();
    // The extension already shows on the meta line below, so the title drops
    // it. A failed row shows 无法读取 there instead and keeps the full name.
    const suffix = `.${entry.ext}`;
    const displayName =
      !failed &&
      entry.name.length > suffix.length &&
      entry.name.toLowerCase().endsWith(suffix.toLowerCase())
        ? entry.name.slice(0, -suffix.length)
        : entry.name;
    const pageBadge =
      entry.kind === "pdf" && (entry.pdfTotal ?? 1) > 1
        ? `${entry.currentPage ?? 1} / ${entry.pdfTotal}`
        : null;

    return (
      <div className="group relative" role="row" aria-selected={active}>
        <div
          ref={ref}
          role="gridcell"
          tabIndex={tabbable ? 0 : -1}
          onClick={(event) => onSelect(entry.id, event)}
          // Full reason on hover; the canvas shows it in full once selected.
          title={entry.loadError ?? undefined}
          className={cn(
            "grid w-full grid-cols-[34px_minmax(0,1fr)_auto] items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors duration-100",
            CELL_FOCUS,
            active ? ACTIVE_ROW : "text-foreground-muted",
          )}
        >
          <span className="grid h-11 w-[34px] place-items-center rounded-lg border border-border bg-surface-2">
            {checked !== undefined ? (
              <span
                role="checkbox"
                onClick={(e) => {
                  e.stopPropagation();
                  if (!failed) onToggleCheck?.(entry.id);
                }}
                // Keep focus where it is: focusing this row without making it
                // current would leave Space acting on a different row.
                onMouseDown={(e) => e.preventDefault()}
                aria-checked={checked}
                aria-disabled={failed || undefined}
                aria-label={t("batch.selectFile", { name: entry.name })}
                className={cn(
                  "grid h-4 w-4 place-items-center rounded border",
                  checked
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border-strong bg-background",
                  failed && "opacity-40",
                )}
              >
                {checked && <Check className="h-3 w-3" strokeWidth={2.5} />}
              </span>
            ) : (
              <Icon
                className={cn(
                  "h-4 w-4",
                  failed ? "text-destructive" : "text-foreground-subtle",
                )}
                strokeWidth={1.5}
              />
            )}
          </span>
          <span className="min-w-0">
            <span className="block truncate text-sm font-semibold">
              {entry.isStarred && (
                <Star
                  aria-label={t("queue.starred")}
                  className="mr-1 inline h-3 w-3 fill-current text-amber-600 dark:text-amber-400"
                />
              )}
              <QueueHighlight text={displayName} ranges={nameRanges} />
            </span>
            <span className="mt-0.5 flex min-w-0 items-center gap-1">
              <span
                className={cn(
                  "shrink-0 truncate font-mono text-[11px]",
                  failed ? "text-destructive" : "text-foreground-subtle",
                )}
              >
                {meta}
              </span>
              {tags.length > 0 && (
                <span
                  className="flex min-w-0 items-center gap-1"
                  title={t("queue.tags", { tags: tags.join(", ") })}
                >
                  {tags.slice(0, MAX_VISIBLE_TAGS).map((tag) => (
                    <span
                      key={tag}
                      className="min-w-0 max-w-[72px] truncate rounded bg-surface-overlay px-1 text-[10px] leading-4 text-foreground-muted"
                    >
                      {tag}
                    </span>
                  ))}
                  {tags.length > MAX_VISIBLE_TAGS && (
                    <span className="shrink-0 text-[10px] text-foreground-subtle">
                      +{tags.length - MAX_VISIBLE_TAGS}
                    </span>
                  )}
                </span>
              )}
            </span>
            {newspaper && (
              <span className="mt-0.5 block truncate text-[11px] text-foreground-subtle">
                <QueueHighlight text={newspaper} ranges={newspaperRanges} />
              </span>
            )}
          </span>
          <span className="flex flex-col items-end gap-1.5">
            <QueueResultStatus file={entry} />
            {pageBadge && (
              <span className="shrink-0 font-mono text-[10px] tabular-nums text-foreground-subtle">
                {pageBadge}
              </span>
            )}
          </span>
        </div>
      </div>
    );
  }),
);

export const QueueItemCompact = forwardRef<HTMLDivElement, QueueItemProps>(
  function QueueItemCompact({ entry, active, tabbable, onSelect }, ref) {
    const t = useT();
    const failed = !!entry.loadError;
    const Icon = failed
      ? FileWarning
      : entry.kind === "pdf"
        ? FileText
        : FileImage;
    const tooltip = failed
      ? `${entry.name} · ${entry.loadError}`
      : entry.kind === "pdf" && (entry.pdfTotal ?? 1) > 1
        ? `${entry.name} · ${entry.currentPage ?? 1}/${entry.pdfTotal}`
        : entry.name;

    return (
      <div className="group relative" role="row" aria-selected={active}>
        <div
          ref={ref}
          role="gridcell"
          tabIndex={tabbable ? 0 : -1}
          onClick={(event) => onSelect(entry.id, event)}
          title={tooltip}
          aria-label={tooltip}
          className={cn(
            "relative grid h-10 w-full place-items-center rounded-lg transition-colors duration-100",
            CELL_FOCUS,
            active ? ACTIVE_ROW : "text-foreground-muted",
          )}
        >
          <Icon
            className={cn("h-4 w-4", failed && "text-destructive")}
            strokeWidth={1.5}
          />
          {entry.isStarred && (
            <Star
              aria-label={t("queue.starred")}
              className="absolute bottom-1 right-2 h-2.5 w-2.5 fill-current text-amber-600 dark:text-amber-400"
            />
          )}
        </div>
      </div>
    );
  },
);

/** Ranges refer to the original text, never the folded spelling. */
export function QueueHighlight({
  text,
  ranges = [],
}: {
  text: string;
  ranges?: SearchRange[];
}) {
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  for (const [start, rawEnd] of ranges) {
    const end = Math.min(text.length, rawEnd);
    if (start >= text.length || end <= cursor) continue;
    if (start > cursor) parts.push(text.slice(cursor, start));
    parts.push(
      <mark
        key={`${start}:${end}`}
        className="rounded-sm bg-amber-200/80 text-inherit dark:bg-amber-500/35"
      >
        {text.slice(Math.max(cursor, start), end)}
      </mark>,
    );
    cursor = end;
  }
  parts.push(text.slice(cursor));
  return <>{parts}</>;
}
