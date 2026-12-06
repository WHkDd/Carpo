import { describe, it, expect, beforeEach } from "vitest";
import { create } from "zustand";
import { immer } from "zustand/middleware/immer";
import { createQueueSlice, type QueueSlice } from "../queueSlice";
import { createUiSlice, type UiSlice } from "../uiSlice";
import { createFileViewSlice, type FileViewSlice } from "../fileViewSlice";
import { createPageStateSlice, type PageStateSlice } from "../pageStateSlice";
import { createSelectionSlice, type SelectionSlice } from "../selectionSlice";
import { createJobSlice, type JobSlice } from "../jobSlice";
import { createSettingsSlice, type SettingsSlice } from "../settingsSlice";

type Store =
  QueueSlice &
  UiSlice &
  FileViewSlice &
  PageStateSlice &
  SelectionSlice &
  SettingsSlice &
  JobSlice;

function makeStore() {
  return create<Store>()(
    immer((...args) => ({
      ...createQueueSlice(...args),
      ...createUiSlice(...args),
      ...createFileViewSlice(...args),
      ...createPageStateSlice(...args),
      ...createSelectionSlice(...args),
      ...createSettingsSlice(...args),
      ...createJobSlice(...args),
    }))
  );
}

describe("pageStateSlice", () => {
  let store: ReturnType<typeof makeStore>;

  beforeEach(() => {
    store = makeStore();
  });

  const fid = "file-1";
  const page = 1;
  const block = (id: string) => ({
    id,
    x: 0,
    y: 0,
    w: 10,
    h: 10,
    articleId: null,
    articleOrder: null,
  });

  it("addArticle stores articles at document scope and orders page blocks", () => {
    const b1 = { id: "b1", x: 0, y: 0, w: 10, h: 10, articleId: null, articleOrder: null };
    const b2 = { id: "b2", x: 0, y: 0, w: 10, h: 10, articleId: null, articleOrder: null };
    store.getState().addBlock(fid, page, b1);
    store.getState().addBlock(fid, page, b2);
    store.getState().addArticle(fid, page, { id: "a1", num: 1, title: "" }, ["b2", "b1"]);

    const pageState = store.getState().getPageState(fid, page);
    const docState = store.getState().getDocumentState(fid);
    expect(docState.articles).toEqual([
      {
        id: "a1",
        num: 1,
        title: "",
        blockRefs: [
          { page, blockId: "b2", order: 1 },
          { page, blockId: "b1", order: 2 },
        ],
      },
    ]);
    expect(pageState.blocks[0]!.articleId).toBe("a1");
    expect(pageState.blocks[0]!.articleOrder).toBe(2); // b1 is second in list
    expect(pageState.blocks[1]!.articleId).toBe("a1");
    expect(pageState.blocks[1]!.articleOrder).toBe(1); // b2 is first in list
  });

  it("removeArticle clears its OCR text and rebuilds assembled document", () => {
    store.getState().addBlock(fid, page, block("b1"));
    store.getState().addBlock(fid, page, block("b2"));
    store.getState().addArticle(fid, page, { id: "a1", num: 1, title: "报道1" }, ["b1"]);
    store.getState().addArticle(fid, page, { id: "a2", num: 2, title: "报道2" }, ["b2"]);
    store.getState().setArticleOcrTexts(fid, {
      a1: "deleted text",
      a2: "kept text",
    });
    store.getState().setDocumentResult(fid, "stale deleted text kept text");

    store.getState().removeArticle(fid, "a1");

    expect(store.getState().articleOcrTexts[fid]).toEqual({ a2: "kept text" });
    expect(store.getState().documentResults[fid]).toContain("kept text");
    expect(store.getState().documentResults[fid]).not.toContain("deleted text");
  });

  it("markSelectionAsArticle can append blocks from another page to the same article", () => {
    store.getState().addBlock(fid, 1, block("p1b1"));
    store.getState().addBlock(fid, 2, block("p2b1"));
    store.getState().pushSelection(fid, 1, "p1b1");
    const article = store.getState().markSelectionAsArticle(fid, 1);

    store.getState().pushSelection(fid, 2, "p2b1");
    store.getState().markSelectionAsArticle(fid, 2, article!.id);

    expect(store.getState().getDocumentState(fid).articles).toHaveLength(1);
    expect(store.getState().getDocumentState(fid).articles[0]!.blockRefs).toEqual([
      { page: 1, blockId: "p1b1", order: 1 },
      { page: 2, blockId: "p2b1", order: 2 },
    ]);
    expect(store.getState().getPageState(fid, 2).blocks[0]!.articleOrder).toBe(2);
  });

  it("markSelectionAsArticle creates one article from a cross-page draft queue", () => {
    store.getState().addBlock(fid, 1, block("p1b1"));
    store.getState().addBlock(fid, 1, block("p1b2"));
    store.getState().addBlock(fid, 2, block("p2b1"));
    store.getState().pushSelection(fid, 1, "p1b1");
    store.getState().pushSelection(fid, 1, "p1b2");
    store.getState().pushSelection(fid, 2, "p2b1");

    store.getState().markSelectionAsArticle(fid, 2);

    expect(store.getState().getDocumentState(fid).articles[0]!.blockRefs).toEqual([
      { page: 1, blockId: "p1b1", order: 1 },
      { page: 1, blockId: "p1b2", order: 2 },
      { page: 2, blockId: "p2b1", order: 3 },
    ]);
    expect(store.getState().getFileSelectionOrder(fid)).toEqual([]);
    expect(store.getState().getPageState(fid, 2).blocks[0]!.articleOrder).toBe(3);
  });

  it("clearArticles keeps document metadata but deletes all article blocks", () => {
    store.getState().addBlock(fid, 1, block("b1"));
    store.getState().addBlock(fid, 2, block("b2"));
    store.getState().addBlock(fid, 2, block("loose"));
    store.getState().updateDocumentMetadata(fid, {
      newspaperName: "申报",
      newspaperDate: "1923-01-01",
    });
    store.getState().addArticle(fid, 1, { id: "a1", num: 1, title: "报道1" }, ["b1"]);
    store.getState().addArticle(fid, 2, { id: "a2", num: 2, title: "报道2" }, ["b2"]);

    store.getState().clearArticles(fid);

    expect(store.getState().getDocumentState(fid)).toMatchObject({
      articles: [],
      newspaperName: "申报",
      newspaperDate: "1923-01-01",
    });
    expect(store.getState().getPageState(fid, 1).blocks).toEqual([]);
    expect(store.getState().getPageState(fid, 2).blocks.map((b) => b.id)).toEqual([
      "loose",
    ]);
  });

  it("removeBlocks prunes document article refs and removes empty articles", () => {
    store.getState().addBlock(fid, page, block("b1"));
    store.getState().addArticle(fid, page, { id: "a1", num: 1, title: "报道1" }, ["b1"]);

    store.getState().removeBlocks(fid, page, ["b1"]);

    expect(store.getState().getDocumentState(fid).articles).toEqual([]);
  });

  it("removeBlocks compacts remaining article order", () => {
    ["b1", "b2", "b3", "b4"].forEach((id) =>
      store.getState().addBlock(fid, page, block(id))
    );
    store
      .getState()
      .addArticle(fid, page, { id: "a1", num: 1, title: "报道1" }, [
        "b1",
        "b2",
        "b3",
        "b4",
      ]);

    store.getState().removeBlocks(fid, page, ["b1", "b2"]);

    expect(store.getState().getDocumentState(fid).articles[0]!.blockRefs).toEqual([
      { page, blockId: "b3", order: 1 },
      { page, blockId: "b4", order: 2 },
    ]);
    expect(store.getState().getPageState(fid, page).blocks).toMatchObject([
      { id: "b3", articleOrder: 1 },
      { id: "b4", articleOrder: 2 },
    ]);
  });

  it("removeBlocks compacts cross-page article refs and syncs page metadata", () => {
    store.getState().addBlock(fid, 1, block("p1b1"));
    store.getState().addBlock(fid, 2, block("p2b1"));
    store.getState().addBlock(fid, 3, block("p3b1"));
    store.getState().pushSelection(fid, 1, "p1b1");
    store.getState().pushSelection(fid, 2, "p2b1");
    store.getState().pushSelection(fid, 3, "p3b1");
    const article = store.getState().markSelectionAsArticle(fid, 1);

    store.getState().removeBlocks(fid, 2, ["p2b1"]);

    expect(store.getState().getDocumentState(fid).articles[0]!.blockRefs).toEqual([
      { page: 1, blockId: "p1b1", order: 1 },
      { page: 3, blockId: "p3b1", order: 2 },
    ]);
    expect(store.getState().getPageState(fid, 1).blocks[0]).toMatchObject({
      articleId: article!.id,
      articleOrder: 1,
    });
    expect(store.getState().getPageState(fid, 3).blocks[0]).toMatchObject({
      articleId: article!.id,
      articleOrder: 2,
    });
    expect(store.getState().getPageState(fid, 2).blocks).toEqual([]);
  });

  it("removeBlocks clears editingBlock if it falls in the removed set", () => {
    store.getState().addBlock(fid, page, block("b1"));
    store.getState().addBlock(fid, page, block("b2"));
    store.getState().setEditingBlock(fid, { page, blockId: "b2" });
    store.getState().removeBlocks(fid, page, ["b1", "b2"]);
    expect(store.getState().getEditingBlockId(fid, page)).toBe(null);
  });

  it("updateArticle rebuilds assembled documentResults immediately", () => {
    store.getState().addFile({ id: fid, path: "/a", name: "a", ext: "png", kind: "image" });
    store.getState().addBlock(fid, page, block("b1"));
    store.getState().addArticle(fid, page, { id: "a1", num: 1, title: "旧标题" }, ["b1"]);
    store.getState().updateArticleOcrText(fid, "a1", "正文内容");
    expect(store.getState().documentResults[fid]).toContain("旧标题");

    store.getState().updateArticle(fid, "a1", { title: "新标题" });
    expect(store.getState().documentResults[fid]).toContain("新标题");
    expect(store.getState().documentResults[fid]).not.toContain("旧标题");
  });

  it("prunes articleOcrRegions, proofreadReviews, and selectedArticleIds when articles are removed", () => {
    store.getState().addFile({ id: fid, path: "/a", name: "a", ext: "png", kind: "image" });
    store.getState().addBlock(fid, page, block("b1"));
    store.getState().addBlock(fid, page, block("b2"));
    store.getState().addArticle(fid, page, { id: "a1", num: 1, title: "报道1" }, ["b1"]);
    store.getState().addArticle(fid, page, { id: "a2", num: 2, title: "报道2" }, ["b2"]);
    store.getState().setArticleOcrTexts(fid, { a1: "文1", a2: "文2" });
    store.setState((s) => {
      s.articleOcrRegions[fid] = {
        a1: "1:0,0,10,10",
        a2: "1:0,0,10,10",
      };
      s.selectedArticleIds = ["a1", "a2"];
    });
    store.getState().setProofreadReviews(fid, {
      "article:a1": {
        target: { mode: "grouped", articleId: "a1" },
        baseText: "文1",
        suggestions: [],
        model: "gpt-4o",
        discarded: 0,
        status: "pending",
        createdAt: 1,
      },
      "article:a2": {
        target: { mode: "grouped", articleId: "a2" },
        baseText: "文2",
        suggestions: [],
        model: "gpt-4o",
        discarded: 0,
        status: "pending",
        createdAt: 2,
      },
    });

    // Emptying a1 via removeBlocks must prune all derived state for a1.
    store.getState().removeBlocks(fid, page, ["b1"]);
    expect(store.getState().articleOcrTexts[fid]).toEqual({ a2: "文2" });
    expect(store.getState().articleOcrRegions[fid]?.a1).toBeUndefined();
    expect(store.getState().articleOcrRegions[fid]?.a2).toBeDefined();
    expect(store.getState().proofreadReviews[fid]?.["article:a1"]).toBeUndefined();
    expect(store.getState().proofreadReviews[fid]?.["article:a2"]).toBeDefined();
    expect(store.getState().selectedArticleIds).toEqual(["a2"]);

    // clearArticles prunes the rest.
    store.getState().clearArticles(fid);
    expect(store.getState().articleOcrTexts[fid]).toBeUndefined();
    expect(store.getState().articleOcrRegions[fid]).toBeUndefined();
    expect(store.getState().proofreadReviews[fid]).toBeUndefined();
    expect(store.getState().selectedArticleIds).toEqual([]);
  });

  it("updateBlocks patches multiple blocks in one update", () => {
    store.getState().addBlock(fid, page, block("b1"));
    store.getState().addBlock(fid, page, block("b2"));
    store.getState().updateBlocks(fid, page, [
      { id: "b1", patch: { x: 15, y: 20 } },
      { id: "b2", patch: { x: 30, y: 40 } },
    ]);
    const blocks = store.getState().getPageState(fid, page).blocks;
    expect(blocks[0]).toMatchObject({ id: "b1", x: 15, y: 20 });
    expect(blocks[1]).toMatchObject({ id: "b2", x: 30, y: 40 });
  });
});

describe("batch metadata actions", () => {
  let store: ReturnType<typeof makeStore>;

  beforeEach(() => {
    store = makeStore();
  });

  it("addTagToFiles trims, skips duplicates and ignores empty tags", () => {
    store.getState().addTagToFiles(["f1", "f2"], " 社會 ");
    store.getState().addTagToFiles(["f1"], "社會");
    store.getState().addTagToFiles(["f1"], "經濟");
    store.getState().addTagToFiles(["f1"], "   ");
    expect(store.getState().getDocumentState("f1").tags).toEqual(["社會", "經濟"]);
    expect(store.getState().getDocumentState("f2").tags).toEqual(["社會"]);
  });

  it("renaming the newspaper re-assembles an already recognized document", () => {
    store.getState().addArticle("f1", 1, { id: "a1", num: 0, title: "標題" }, []);
    store.getState().addFile({ id: "f1", path: "/a", name: "a", ext: "png", kind: "image" });
    store.getState().updateArticleOcrText("f1", "a1", "正文");
    store.getState().setNewspaperNameForFiles(["f1"], "申報");
    expect(store.getState().documentResults.f1).toBe("申報\n\n\n標題\n正文");
    store.getState().updateDocumentMetadata("f1", { newspaperName: "大公報" });
    expect(store.getState().documentResults.f1).toBe("大公報\n\n\n標題\n正文");
  });

  it("replaceAutoBlocks swaps stale ungrouped auto boxes but keeps grouped and hand-drawn ones", () => {
    const base = { articleId: null, articleOrder: null };
    const s = store.getState();
    s.addBlock("f", 1, { id: "manual", x: 0, y: 0, w: 100, h: 100, ...base });
    s.addBlock("f", 1, { id: "oldAuto", x: 200, y: 0, w: 100, h: 100, auto: true, ...base });
    s.addBlock("f", 1, { id: "groupedAuto", x: 400, y: 0, w: 100, h: 100, auto: true, ...base });
    s.pushSelection("f", 1, "groupedAuto");
    s.markSelectionAsArticle("f", 1);
    s.pushSelection("f", 1, "oldAuto");

    const added = store.getState().replaceAutoBlocks("f", 1, [
      // Duplicates the hand-drawn box — skipped.
      { id: "dupManual", x: 5, y: 5, w: 95, h: 95, auto: true, ...base },
      // Same spot as the stale auto box, which is gone — so it lands.
      { id: "newAuto", x: 200, y: 0, w: 100, h: 100, auto: true, ...base },
    ]);

    expect(added).toBe(1);
    const ids = store.getState().getPageState("f", 1).blocks.map((b) => b.id);
    expect(ids.sort()).toEqual(["groupedAuto", "manual", "newAuto"]);
    expect(store.getState().getSelectionOrder("f", 1)).toEqual([]);
  });
});
