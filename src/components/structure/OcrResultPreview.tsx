import { memo, useCallback, useEffect, useMemo, useState } from "react";
import ReactMarkdown, {
  defaultUrlTransform,
  type Components,
} from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { useT } from "@/i18n";
import {
  layoutCanvasMapping,
  scaleLayoutBBox,
  type LayoutPage,
} from "@/lib/layout-document";
import { encodeBitmapRegionAsJpegBase64 } from "@/lib/capture";

interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  data?: {
    hName?: string;
    hProperties?: Record<string, unknown>;
    hChildren?: HtmlNode[];
  };
}
interface HtmlNode {
  type: "element" | "text";
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HtmlNode[];
}

const SUPPORTED_TAGS = new Set([
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "td",
  "th",
  "caption",
  "colgroup",
  "col",
  "div",
  "p",
  "span",
  "br",
  "sup",
  "sub",
  "strong",
  "b",
  "em",
  "i",
  "u",
  "s",
  "del",
  "img",
  "a",
  "blockquote",
  "ul",
  "ol",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
]);
const DROP_CONTENT = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "form",
  "input",
  "button",
  "svg",
  "math",
  "template",
  "link",
  "meta",
  "base",
]);

function safeImageSource(value: string | undefined): string | undefined {
  if (!value) return undefined;
  // Relative Paddle image names need an explicit mapping; they are not paths
  // relative to tauri://localhost and must not accidentally request app files.
  if (/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(value))
    return value;
  try {
    const url = new URL(value);
    return ["https:", "http:", "blob:", "asset:"].includes(url.protocol)
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

/** Rebuild only supported tags and attributes, never inserting parsed HTML. */
function supportedHtml(node: Node): HtmlNode[] {
  if (node.nodeType === Node.TEXT_NODE)
    return [{ type: "text", value: node.textContent ?? "" }];
  if (node.nodeType !== Node.ELEMENT_NODE) return [];
  const element = node as Element;
  const tag = element.tagName.toLowerCase();
  if (DROP_CONTENT.has(tag)) return [];
  const children = Array.from(node.childNodes)
    .flatMap(supportedHtml)
    .filter(
      (child) =>
        !["table", "thead", "tbody", "tfoot", "tr", "colgroup"].includes(tag) ||
        child.type !== "text" ||
        !!child.value?.trim(),
    );
  if (!SUPPORTED_TAGS.has(tag)) return children;
  const properties: Record<string, unknown> = {};
  const alignment =
    element.getAttribute("align")?.toLowerCase() ||
    (element as HTMLElement).style?.textAlign;
  if (["left", "center", "right"].includes(alignment ?? ""))
    properties.style = `text-align: ${alignment}`;
  if ((tag === "div" || tag === "p") && alignment === "center")
    properties.className = ["ocr-centered"];
  for (const [attribute, property] of [
    ["colspan", "colSpan"],
    ["rowspan", "rowSpan"],
    ["span", "span"],
  ]) {
    const raw = element.getAttribute(attribute!);
    if (raw && /^(?:td|th|col|colgroup)$/.test(tag)) {
      const number = Number(raw);
      if (Number.isFinite(number))
        properties[property!] = Math.max(1, Math.min(100, Math.floor(number)));
    }
  }
  if (tag === "img") {
    properties.src = element.getAttribute("src") ?? "";
    properties.alt = element.getAttribute("alt") ?? "";
  }
  if (tag === "a")
    properties.href = defaultUrlTransform(element.getAttribute("href") ?? "");
  return [{ type: "element", tagName: tag, properties, children }];
}

function inlineTag(
  node: MarkdownNode,
): { closing: boolean; name: string } | null {
  if (node.type !== "html") return null;
  const match = /^<\s*(\/?)\s*(sup|sub|span|strong|b|em|i|u|s|del)\s*>$/i.exec(
    node.value?.trim() ?? "",
  );
  return match ? { closing: !!match[1], name: match[2]!.toLowerCase() } : null;
}

/** Runs on Markdown's syntax tree so fenced/inline code stays literal. */
function paddleMarkup() {
  return function transform(tree: MarkdownNode) {
    function visit(node: MarkdownNode) {
      if (node.type === "inlineMath") {
        const script = /^\s*([\^_])\s*\{([^{}]*)\}\s*$/.exec(node.value ?? "");
        if (script) {
          node.type = "paddleInline";
          node.data = { hName: script[1] === "^" ? "sup" : "sub" };
          node.children = [{ type: "text", value: script[2] }];
          delete node.value;
        }
      }
      if (!node.children) return;
      const children = node.children;
      for (let i = 0; i < children.length; i++) {
        const child = children[i]!;
        const opening = inlineTag(child);
        if (opening && !opening.closing) {
          let depth = 1;
          let end = i + 1;
          for (; end < children.length; end++) {
            const tag = inlineTag(children[end]!);
            if (tag?.name === opening.name) depth += tag.closing ? -1 : 1;
            if (depth === 0) break;
          }
          if (depth === 0) {
            const replacement: MarkdownNode = {
              type: "paddleInline",
              data: { hName: opening.name },
              children: children.slice(i + 1, end),
            };
            children.splice(i, end - i + 1, replacement);
            visit(replacement);
            continue;
          }
        }
        if (child.type === "html") {
          const rawHtml = child.value ?? "";
          // Table fragments such as orphan <tr>/<td> need a <table> parsing
          // context or HTML5's parser strips the table tags before we walk them.
          const wrappedHtml = /^\s*<(?:td|th)\b/i.test(rawHtml)
            ? `<table><tbody><tr>${rawHtml}</tr></tbody></table>`
            : /^\s*<(?:tr|thead|tbody|tfoot|colgroup|col)\b/i.test(rawHtml)
              ? `<table>${rawHtml}</table>`
              : rawHtml;
          const parsed = new DOMParser().parseFromString(
            wrappedHtml,
            "text/html",
          );
          const html = Array.from(parsed.body.childNodes).flatMap(
            supportedHtml,
          );
          const inline =
            node.type !== "root" &&
            node.type !== "blockquote" &&
            node.type !== "listItem";
          children[i] = {
            type: inline ? "paddleInline" : "paragraph",
            data: { hName: inline ? "span" : "div", hChildren: html },
            children: [],
          };
        } else visit(child);
      }
    }
    visit(tree);
  };
}

function PreviewImage({ source, alt }: { source?: string; alt?: string }) {
  const t = useT();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [source]);
  if (!source || failed)
    return (
      <span
        className="ocr-image-placeholder"
        role="img"
        aria-label={t("ocr.previewImageMissing")}
      >
        {alt || t("ocr.previewImageMissing")}
      </span>
    );
  return (
    <img
      src={source}
      alt={alt || t("ocr.previewImage")}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

const REMARK_PLUGINS = [remarkGfm, remarkMath, paddleMarkup];
const REHYPE_PLUGINS: [typeof rehypeKatex, { strict: boolean; trust: boolean }][] = [
  [rehypeKatex, { strict: true, trust: false }],
];
const DISALLOWED_ELEMENTS = [
  "script",
  "iframe",
  "object",
  "embed",
  "form",
  "input",
  "button",
];
const MARKDOWN_COMPONENTS: Components = {
  img: ({ src, alt }) => (
    <PreviewImage source={safeImageSource(src)} alt={alt} />
  ),
};

const EMPTY_IMAGES: Record<string, string> = {};

/** Paddle's limited HTML is rendered alongside ordinary Markdown and math. */
export const OcrResultPreview = memo(function OcrResultPreview({
  text,
  imageSources = EMPTY_IMAGES,
  layout,
  source,
}: {
  text: string;
  imageSources?: Record<string, string>;
  layout?: LayoutPage;
  source?: { objectUrl: string; width: number; height: number };
}) {
  const [crops, setCrops] = useState<{
    layout?: LayoutPage;
    url?: string;
    images: Record<string, string>;
  }>({ images: {} });
  useEffect(() => {
    const mapping = layoutCanvasMapping(layout, source);
    const blocks = layout?.blocks.filter((block) => block.imageRef) ?? [];
    if (!mapping || !source || !blocks.length) return;
    let cancelled = false;
    const capture = async () => {
      const response = await fetch(source.objectUrl);
      if (!response.ok || cancelled) return;
      const blob = await response.blob();
      if (cancelled) return;
      const bitmap = await createImageBitmap(blob);
      const images: Record<string, string> = {};
      try {
        for (const block of blocks) {
          if (cancelled) return;
          try {
            const encoded = encodeBitmapRegionAsJpegBase64(
              bitmap,
              scaleLayoutBBox(block.bbox, mapping),
              { sourceSize: { width: source.width, height: source.height } },
            );
            images[block.imageRef!] = `data:image/jpeg;base64,${encoded.base64}`;
          } catch {
            /* A missing crop keeps the explicit placeholder. */
          }
        }
      } finally {
        bitmap.close?.();
      }
      if (!cancelled) setCrops({ layout, url: source.objectUrl, images });
    };
    void capture().catch(() => {
      /* The text remains readable if the page image was evicted. */
    });
    return () => {
      cancelled = true;
    };
  }, [layout, source]);
  const localImages = useMemo(
    () =>
      crops.layout === layout && crops.url === source?.objectUrl
        ? crops.images
        : EMPTY_IMAGES,
    [crops, layout, source?.objectUrl],
  );
  const urlTransform = useCallback(
    (url: string, key: string) =>
      key === "src"
        ? (safeImageSource(localImages[url] ?? imageSources[url] ?? url) ?? "")
        : defaultUrlTransform(url),
    [localImages, imageSources],
  );
  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={REHYPE_PLUGINS}
      urlTransform={urlTransform}
      components={MARKDOWN_COMPONENTS}
      disallowedElements={DISALLOWED_ELEMENTS}
      unwrapDisallowed
    >
      {text}
    </ReactMarkdown>
  );
});
