import type { StateCreator } from "zustand";
import type { QueueSlice } from "./queueSlice";
import type { UiSlice } from "./uiSlice";
import type { FileViewSlice } from "./fileViewSlice";
import type { SelectionSlice } from "./selectionSlice";
import type { SettingsSlice } from "./settingsSlice";
import type { JobSlice } from "./jobSlice";
import { assembleDocument } from "@/lib/format-doc";
import { t } from "@/i18n";

export interface Block {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Degrees clockwise about the box centre; absent means 0. `x/y/w/h` stay
   *  the unrotated box, so a tilted scan can be traced without pulling in the
   *  neighbouring column. */
  rotation?: number;
  /** Placed by "识别版面" and not touched since. Re-running detection replaces
   *  these while they are still ungrouped; any edit makes the block manual. */
  auto?: boolean;
  articleId: string | null;
  articleOrder: number | null;
}

export interface ArticleBlockRef {
  page: number;
  blockId: string;
  order: number;
}

export interface Article {
  id: string;
  num: number;
  title: string;
  blockRefs: ArticleBlockRef[];
}

export type ArticleInput = Omit<Article, "blockRefs"> &
  Partial<Pick<Article, "blockRefs">>;

export interface PageState {
  blocks: Block[];
}

export interface DocumentState {
  articles: Article[];
  newspaperName: string;
  newspaperDate: string;
  /** Free-form labels used to group files for batch export. Session-scoped
   *  like the rest of the document state; order is insertion order. */
  tags: string[];
}

/** Raw page-range input used by the whole-file OCR trigger. Empty or missing
 *  input means "use the full page range" — equivalent to "全部". Stored per
 *  file so switching files (and switching back) preserves a custom range. */
export type WholeFileRangeInput = string;

export const EMPTY_PAGE_STATE: PageState = Object.freeze({
  blocks: Object.freeze([]) as unknown as Block[],
}) as PageState;

export const EMPTY_DOCUMENT_STATE: DocumentState = Object.freeze({
  articles: Object.freeze([]) as unknown as Article[],
  newspaperName: "",
  newspaperDate: "",
  tags: Object.freeze([]) as unknown as string[],
}) as DocumentState;

function makePageState(): PageState {
  return { blocks: [] };
}

function makeDocumentState(): DocumentState {
  return { articles: [], newspaperName: "", newspaperDate: "", tags: [] };
}

/** The canonical form a tag is stored in, or null when nothing is left.
 *  Case is kept: "申報" and "申报" are different tags on purpose. */
export function normalizeTag(tag: string): string | null {
  const trimmed = tag.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export interface PageStateSlice {
  pageStates: Record<string, PageState>;
  documentStates: Record<string, DocumentState>;
  /** fileId → user-chosen subrange for the whole-file OCR trigger. `null`
   *  means full range (default). Cleared in `queueSlice.removeFile`. */
  wholeFileRange: Record<string, WholeFileRangeInput | null>;
  addBlock: (fileId: string, page: number, block: Block) => void;
  updateBlock: (
    fileId: string,
    page: number,
    blockId: string,
    patch: Partial<Omit<Block, "id">>
  ) => void;
  updateBlocks: (
    fileId: string,
    page: number,
    updates: Array<{ id: string; patch: Partial<Omit<Block, "id">> }>
  ) => void;
  removeBlocks: (fileId: string, page: number, blockIds: string[]) => void;
  /** Swaps the page's ungrouped auto blocks for `blocks`, skipping any that
   *  mostly overlap a block that stays. Returns how many were added. */
  replaceAutoBlocks: (fileId: string, page: number, blocks: Block[]) => number;
  addArticle: (
    fileId: string,
    page: number,
    article: ArticleInput,
    blockIds: string[]
  ) => void;
  markSelectionAsArticle: (
    fileId: string,
    page: number,
    articleId?: string
  ) => Article | null;
  removeArticle: (fileId: string, articleId: string) => void;
  updateArticle: (
    fileId: string,
    articleId: string,
    patch: Partial<Omit<Article, "id" | "blockRefs">>
  ) => void;
  clearArticles: (fileId: string) => void;
  updateDocumentMetadata: (
    fileId: string,
    patch: Partial<Pick<DocumentState, "newspaperName" | "newspaperDate">>
  ) => void;
  /** Batch metadata from the queue's selection mode. Each writes every
   *  listed file in one update. An empty name clears it. */
  setNewspaperNameForFiles: (fileIds: string[], name: string) => void;
  setNewspaperDateForFiles: (fileIds: string[], date: string) => void;
  /** No-op for a tag that normalizes to empty or a file that already has
   *  it. */
  addTagToFiles: (fileIds: string[], tag: string) => void;
  removeTagFromFiles: (fileIds: string[], tag: string) => void;
  /** Set a raw page-range string for whole-file OCR. Pass `null` or an empty
   *  string to reset to "full range". The parser in `src/lib/page-range.ts`
   *  owns normalization and validation against the current file's `pdfTotal`. */
  setWholeFileRange: (fileId: string, range: WholeFileRangeInput | null) => void;
  getPageState: (fileId: string, page: number) => PageState;
  getDocumentState: (fileId: string) => DocumentState;
}

export function pageKey(fileId: string, page: number): string {
  return `${fileId}::${page}`;
}

/** Inverse of `pageKey`: the file id a `pageStates` key belongs to. */
export function pageKeyFileId(key: string): string {
  const at = key.lastIndexOf("::");
  return at === -1 ? key : key.slice(0, at);
}

function newArticleId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `a_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function cloneArticle(article: Article): Article {
  return {
    ...article,
    blockRefs: article.blockRefs.map((ref) => ({ ...ref })),
  };
}

function normalizeArticleRefs(article: Article): void {
  article.blockRefs.sort((a, b) => a.order - b.order);
  article.blockRefs.forEach((ref, index) => {
    ref.order = index + 1;
  });
}

/** Matches an auto-generated article title in either language, so titles
 *  minted before a language switch still renumber instead of freezing at
 *  their old index. */
const DEFAULT_ARTICLE_TITLE = /^(?:报道\d+|Article \d+)$/;

export function defaultArticleTitle(num: number): string {
  return t("article.defaultTitle", { num });
}

function renumberArticles(doc: DocumentState): void {
  doc.articles.forEach((article, index) => {
    const nextNum = index + 1;
    const hadDefaultTitle = DEFAULT_ARTICLE_TITLE.test(article.title);
    article.num = nextNum;
    if (hadDefaultTitle) {
      article.title = defaultArticleTitle(nextNum);
    }
    normalizeArticleRefs(article);
  });
}

function removeEmptyArticles(doc: DocumentState): string[] {
  const removed: string[] = [];
  doc.articles = doc.articles.filter((article) => {
    if (article.blockRefs.length === 0) {
      removed.push(article.id);
      return false;
    }
    return true;
  });
  renumberArticles(doc);
  return removed;
}

type PageSelectionState = PageStateSlice & SelectionSlice;
type PageJobState = PageStateSlice & JobSlice;
type PageFullState = QueueSlice &
  UiSlice &
  FileViewSlice &
  PageStateSlice &
  SelectionSlice &
  SettingsSlice &
  JobSlice;

function refKey(ref: { page: number; blockId: string }): string {
  return `${ref.page}::${ref.blockId}`;
}

/** True when the axis-aligned overlap covers over 60% of the smaller box —
 *  i.e. the detected block is a block the user already has. */
function mostlyOverlaps(a: Block, b: Block): boolean {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return false;
  return w * h > 0.6 * Math.min(a.w * a.h, b.w * b.h);
}

function pruneSelectionAndEditing(
  state: PageSelectionState,
  fileId: string,
  refs: readonly ArticleBlockRef[]
): void {
  if (refs.length === 0) return;
  const removedKeys = new Set(refs.map(refKey));
  const selection = state.selectionOrders[fileId];
  if (selection) {
    state.selectionOrders[fileId] = selection.filter(
      (selected) => !removedKeys.has(refKey(selected))
    );
  }
  const editing = state.editingBlock[fileId];
  if (editing && removedKeys.has(refKey(editing))) {
    state.editingBlock[fileId] = null;
  }
}

function pruneRemovedArticles(
  state: PageFullState,
  fileId: string,
  removedIds: readonly string[]
): void {
  if (removedIds.length === 0) return;
  const idSet = new Set(removedIds);
  const texts = state.articleOcrTexts[fileId];
  if (texts) {
    for (const id of removedIds) delete texts[id];
    if (Object.keys(texts).length === 0) delete state.articleOcrTexts[fileId];
  }
  const regions = state.articleOcrRegions[fileId];
  if (regions) {
    for (const id of removedIds) delete regions[id];
    if (Object.keys(regions).length === 0) delete state.articleOcrRegions[fileId];
  }
  const reviews = state.proofreadReviews[fileId];
  if (reviews) {
    for (const id of removedIds) delete reviews[`article:${id}`];
    if (Object.keys(reviews).length === 0) delete state.proofreadReviews[fileId];
  }
  if (state.currentFileId === fileId && state.selectedArticleIds.length > 0) {
    state.selectedArticleIds = state.selectedArticleIds.filter(
      (id) => !idSet.has(id)
    );
  }
}

function refsForBlockIds(
  page: number,
  blockIds: Iterable<string>
): ArticleBlockRef[] {
  return Array.from(blockIds, (blockId) => ({ page, blockId, order: 0 }));
}

function syncArticleBlocks(
  state: PageStateSlice,
  fileId: string,
  doc: DocumentState
): void {
  const pagePrefix = `${fileId}::`;
  const blocksByPage = new Map<number, Map<string, Block>>();

  Object.entries(state.pageStates).forEach(([key, pageState]) => {
    if (!key.startsWith(pagePrefix)) return;
    const page = Number(key.slice(pagePrefix.length));
    if (!Number.isFinite(page)) return;
    const blockById = new Map<string, Block>();
    pageState.blocks.forEach((block) => {
      block.articleId = null;
      block.articleOrder = null;
      blockById.set(block.id, block);
    });
    blocksByPage.set(page, blockById);
  });

  doc.articles.forEach((article) => {
    normalizeArticleRefs(article);
    article.blockRefs.forEach((ref) => {
      const block = blocksByPage.get(ref.page)?.get(ref.blockId);
      if (!block) return;
      block.articleId = article.id;
      block.articleOrder = ref.order;
    });
  });
}

function unassignBlockRefs(
  state: PageFullState,
  fileId: string,
  page: number,
  blockIds: Set<string>
): void {
  const doc = state.documentStates[fileId];
  if (doc) {
    doc.articles.forEach((article) => {
      article.blockRefs = article.blockRefs.filter(
        (ref) => !(ref.page === page && blockIds.has(ref.blockId))
      );
    });
    const removed = removeEmptyArticles(doc);
    syncArticleBlocks(state, fileId, doc);
    if (removed.length > 0) {
      pruneRemovedArticles(state, fileId, removed);
      rebuildDocumentResult(state, fileId, doc);
    }
  }
}

export function rebuildDocumentResult(
  state: PageJobState,
  fileId: string,
  doc: DocumentState
): void {
  const texts = state.articleOcrTexts[fileId] ?? {};
  const ordered = doc.articles
    .map((article) => ({
      title: article.title,
      text: texts[article.id] ?? "",
    }))
    .filter((article) => article.text.length > 0);

  if (ordered.length === 0) {
    delete state.documentResults[fileId];
    return;
  }

  state.documentResults[fileId] = assembleDocument({
    newspaperName: doc.newspaperName,
    newspaperDate: doc.newspaperDate,
    articles: ordered,
  });
}

export const createPageStateSlice: StateCreator<
  QueueSlice &
    UiSlice &
    FileViewSlice &
    PageStateSlice &
    SelectionSlice &
    SettingsSlice &
    JobSlice,
  [["zustand/immer", never]],
  [],
  PageStateSlice
> = (set, get) => ({
  pageStates: {},
  documentStates: {},
  wholeFileRange: {},

  addBlock: (fileId, page, block) =>
    set((state) => {
      const key = pageKey(fileId, page);
      const ps = state.pageStates[key] ?? makePageState();
      ps.blocks.push(block as Block);
      state.pageStates[key] = ps;
    }),

  updateBlock: (fileId, page, blockId, patch) =>
    set((state) => {
      const key = pageKey(fileId, page);
      const ps = state.pageStates[key];
      if (!ps) return;
      const idx = ps.blocks.findIndex((b) => b.id === blockId);
      if (idx === -1) return;
      ps.blocks[idx] = { ...ps.blocks[idx]!, ...patch, auto: undefined };
    }),

  updateBlocks: (fileId, page, updates) =>
    set((state) => {
      if (updates.length === 0) return;
      const key = pageKey(fileId, page);
      const ps = state.pageStates[key];
      if (!ps) return;
      const patchById = new Map(updates.map((u) => [u.id, u.patch]));
      for (let i = 0; i < ps.blocks.length; i++) {
        const block = ps.blocks[i]!;
        const patch = patchById.get(block.id);
        if (patch) ps.blocks[i] = { ...block, ...patch, auto: undefined };
      }
    }),

  removeBlocks: (fileId, page, blockIds) =>
    set((state) => {
      const key = pageKey(fileId, page);
      const ps = state.pageStates[key];
      if (!ps) return;
      const idSet = new Set(blockIds);
      ps.blocks = ps.blocks.filter((b) => !idSet.has(b.id));
      pruneSelectionAndEditing(state, fileId, refsForBlockIds(page, idSet));
      unassignBlockRefs(state, fileId, page, idSet);
    }),

  replaceAutoBlocks: (fileId, page, blocks) => {
    let added = 0;
    set((state) => {
      const key = pageKey(fileId, page);
      const ps = state.pageStates[key] ?? makePageState();
      const stale = new Set(
        ps.blocks.filter((b) => b.auto && !b.articleId).map((b) => b.id)
      );
      ps.blocks = ps.blocks.filter((b) => !stale.has(b.id));
      pruneSelectionAndEditing(state, fileId, refsForBlockIds(page, stale));
      const kept = [...ps.blocks];
      for (const block of blocks) {
        if (kept.some((other) => mostlyOverlaps(block, other))) continue;
        ps.blocks.push(block);
        added++;
      }
      state.pageStates[key] = ps;
    });
    return added;
  },

  addArticle: (fileId, page, article, blockIds) =>
    set((state) => {
      const key = pageKey(fileId, page);
      const ps = state.pageStates[key] ?? makePageState();
      const doc = state.documentStates[fileId] ?? makeDocumentState();
      const idSet = new Set(blockIds);
      unassignBlockRefs(state, fileId, page, idSet);

      const storedArticle: Article = {
        ...article,
        blockRefs:
          article.blockRefs ??
          blockIds.map((blockId, index) => ({
            page,
            blockId,
            order: index + 1,
          })),
      };

      doc.articles.push(storedArticle);
      renumberArticles(doc);
      state.pageStates[key] = ps;
      state.documentStates[fileId] = doc;
      syncArticleBlocks(state, fileId, doc);
    }),

  markSelectionAsArticle: (fileId, page, articleId) => {
    let marked: Article | null = null;

    set((state) => {
      void page;
      const selection = state.selectionOrders[fileId] ?? [];
      if (selection.length === 0) return;

      const pageBlockIds = new Map<number, Set<string>>();
      const selectedRefs = selection.filter((ref) => {
        let ids = pageBlockIds.get(ref.page);
        if (!ids) {
          const ps = state.pageStates[pageKey(fileId, ref.page)];
          ids = new Set(ps?.blocks.map((b) => b.id) ?? []);
          pageBlockIds.set(ref.page, ids);
        }
        return ids.has(ref.blockId);
      });
      if (selectedRefs.length === 0) return;

      const selectedKeys = new Set(selectedRefs.map(refKey));
      const doc = state.documentStates[fileId] ?? makeDocumentState();
      doc.articles.forEach((article) => {
        article.blockRefs = article.blockRefs.filter(
          (ref) => !selectedKeys.has(refKey(ref))
        );
      });

      let article = articleId
        ? doc.articles.find((candidate) => candidate.id === articleId)
        : undefined;
      if (!article) {
        const nextNum =
          doc.articles.reduce((max, candidate) => Math.max(max, candidate.num), 0) + 1;
        article = {
          id: newArticleId(),
          num: nextNum,
          title: defaultArticleTitle(nextNum),
          blockRefs: [],
        };
        doc.articles.push(article);
      }

      const startOrder = article.blockRefs.reduce(
        (max, ref) => Math.max(max, ref.order),
        0
      );
      selectedRefs.forEach((ref, index) => {
        article!.blockRefs.push({
          page: ref.page,
          blockId: ref.blockId,
          order: startOrder + index + 1,
        });
      });

      const removedEmpty: string[] = [];
      doc.articles = doc.articles.filter((candidate) => {
        if (candidate.blockRefs.length > 0 || candidate.id === article!.id) {
          return true;
        }
        removedEmpty.push(candidate.id);
        return false;
      });
      renumberArticles(doc);
      state.selectionOrders[fileId] = [];
      state.documentStates[fileId] = doc;
      syncArticleBlocks(state, fileId, doc);
      if (removedEmpty.length > 0) {
        pruneRemovedArticles(state, fileId, removedEmpty);
        rebuildDocumentResult(state, fileId, doc);
      }
      marked = cloneArticle(article);
    });

    return marked;
  },

  removeArticle: (fileId, articleId) =>
    set((state) => {
      const doc = state.documentStates[fileId];
      if (!doc) return;
      const article = doc.articles.find((candidate) => candidate.id === articleId);
      if (!article) return;

      const refsToDelete = article.blockRefs.map((ref) => ({ ...ref }));
      const byPage = new Map<number, Set<string>>();
      for (const ref of refsToDelete) {
        let ids = byPage.get(ref.page);
        if (!ids) {
          ids = new Set();
          byPage.set(ref.page, ids);
        }
        ids.add(ref.blockId);
      }
      for (const [pageNum, ids] of byPage) {
        const ps = state.pageStates[pageKey(fileId, pageNum)];
        if (ps) {
          ps.blocks = ps.blocks.filter((candidate) => !ids.has(candidate.id));
        }
      }
      pruneSelectionAndEditing(state, fileId, refsToDelete);
      doc.articles = doc.articles.filter((candidate) => candidate.id !== articleId);
      renumberArticles(doc);
      syncArticleBlocks(state, fileId, doc);
      pruneRemovedArticles(state, fileId, [articleId]);
      rebuildDocumentResult(state, fileId, doc);
    }),

  updateArticle: (fileId, articleId, patch) =>
    set((state) => {
      const doc = state.documentStates[fileId];
      if (!doc) return;
      const idx = doc.articles.findIndex((article) => article.id === articleId);
      if (idx === -1) return;
      doc.articles[idx] = { ...doc.articles[idx]!, ...patch };
      if (state.articleOcrTexts[fileId]) {
        rebuildDocumentResult(state, fileId, doc);
      }
    }),

  clearArticles: (fileId) =>
    set((state) => {
      const doc = state.documentStates[fileId] ?? makeDocumentState();
      const removedIds = doc.articles.map((article) => article.id);
      const refsToDelete = doc.articles.flatMap((article) =>
        article.blockRefs.map((ref) => ({ ...ref }))
      );
      const byPage = new Map<number, Set<string>>();
      for (const ref of refsToDelete) {
        let ids = byPage.get(ref.page);
        if (!ids) {
          ids = new Set();
          byPage.set(ref.page, ids);
        }
        ids.add(ref.blockId);
      }
      for (const [pageNum, ids] of byPage) {
        const ps = state.pageStates[pageKey(fileId, pageNum)];
        if (ps) {
          ps.blocks = ps.blocks.filter((candidate) => !ids.has(candidate.id));
        }
      }
      pruneSelectionAndEditing(state, fileId, refsToDelete);
      doc.articles = [];
      state.documentStates[fileId] = doc;
      syncArticleBlocks(state, fileId, doc);
      pruneRemovedArticles(state, fileId, removedIds);
      delete state.articleOcrTexts[fileId];
      delete state.articleOcrRegions[fileId];
      delete state.documentResults[fileId];
      const reviews = state.proofreadReviews[fileId];
      if (reviews) {
        for (const key of Object.keys(reviews)) {
          if (key.startsWith("article:")) delete reviews[key];
        }
        if (Object.keys(reviews).length === 0) delete state.proofreadReviews[fileId];
      }
      if (state.currentFileId === fileId) {
        state.selectedArticleIds = [];
      }
    }),

  updateDocumentMetadata: (fileId, patch) =>
    set((state) => {
      const doc = state.documentStates[fileId] ?? makeDocumentState();
      const next = { ...doc, ...patch };
      state.documentStates[fileId] = next;
      // The assembled text opens with 报刊名 / 日期 — keep it in step, or the
      // panel and the single-file export keep showing the old header.
      if (state.articleOcrTexts[fileId]) rebuildDocumentResult(state, fileId, next);
    }),

  setNewspaperNameForFiles: (fileIds, name) =>
    set((state) => {
      const value = name.trim();
      for (const fileId of fileIds) {
        const doc = state.documentStates[fileId] ?? makeDocumentState();
        doc.newspaperName = value;
        state.documentStates[fileId] = doc;
        if (state.articleOcrTexts[fileId]) rebuildDocumentResult(state, fileId, doc);
      }
    }),

  setNewspaperDateForFiles: (fileIds, date) =>
    set((state) => {
      for (const fileId of new Set(fileIds)) {
        if (!state.files.some((file) => file.id === fileId)) continue;
        const doc = state.documentStates[fileId] ?? makeDocumentState();
        doc.newspaperDate = date.trim();
        state.documentStates[fileId] = doc;
        if (state.articleOcrTexts[fileId]) rebuildDocumentResult(state, fileId, doc);
      }
    }),

  addTagToFiles: (fileIds, tag) =>
    set((state) => {
      const value = normalizeTag(tag);
      if (value === null) return;
      for (const fileId of fileIds) {
        const doc = state.documentStates[fileId] ?? makeDocumentState();
        doc.tags ??= [];
        if (!doc.tags.includes(value)) doc.tags.push(value);
        state.documentStates[fileId] = doc;
      }
    }),

  removeTagFromFiles: (fileIds, tag) =>
    set((state) => {
      const value = normalizeTag(tag);
      if (value === null) return;
      for (const fileId of fileIds) {
        const doc = state.documentStates[fileId];
        if (!doc?.tags?.includes(value)) continue;
        doc.tags = doc.tags.filter((x) => x !== value);
      }
    }),

  setWholeFileRange: (fileId, range) =>
    set((state) => {
      const raw = range?.trim() ?? "";
      if (raw.length === 0) {
        delete state.wholeFileRange[fileId];
      } else {
        state.wholeFileRange[fileId] = raw;
      }
    }),

  getPageState: (fileId, page) => {
    return get().pageStates[pageKey(fileId, page)] ?? EMPTY_PAGE_STATE;
  },

  getDocumentState: (fileId) => {
    return get().documentStates[fileId] ?? EMPTY_DOCUMENT_STATE;
  },
});
