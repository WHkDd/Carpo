// @vitest-environment jsdom

/**
 * `encodeRegionAsJpegBase64` against stubbed browser primitives.
 *
 * jsdom has neither `createImageBitmap` nor a canvas encoder, so both are
 * stubbed here. That is not a weaker test than it looks: the browser's JPEG
 * encoder is not the code under test — what is, is everything around it. Which
 * source rectangle reaches `drawImage`, what the destination size is, whether
 * a silent PNG fallback is caught, whether the `data:` prefix is stripped, and
 * whether the decoded bitmap is released. Those are all this module's own
 * decisions, and every one of them is a way to hand the model a picture of the
 * wrong thing.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  encodeBitmapRegionAsJpegBase64,
  encodeRegionAsJpegBase64,
  scaleCropToBitmap,
} from "./capture";

interface DrawCall {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  dx: number;
  dy: number;
  dw: number;
  dh: number;
}

const drawCalls: DrawCall[] = [];
const toDataUrl = vi.fn(
  (type?: string, quality?: number) =>
    `data:${type};base64,ENCODED(${quality})`
);
const close = vi.fn();
let bitmapSize = { width: 3000, height: 4000 };

beforeEach(() => {
  drawCalls.length = 0;
  toDataUrl.mockClear();
  close.mockClear();
  bitmapSize = { width: 3000, height: 4000 };

  vi.stubGlobal("createImageBitmap", async () => ({
    width: bitmapSize.width,
    height: bitmapSize.height,
    close,
  }));

  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () =>
      ({
        drawImage: (
          _image: unknown,
          sx: number,
          sy: number,
          sw: number,
          sh: number,
          dx: number,
          dy: number,
          dw: number,
          dh: number
        ) => {
          drawCalls.push({ sx, sy, sw, sh, dx, dy, dw, dh });
        },
      }) as unknown as CanvasRenderingContext2D
  );
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(
    toDataUrl as unknown as HTMLCanvasElement["toDataURL"]
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const blob = () => new Blob(["ignored"]);

describe("encodeRegionAsJpegBase64", () => {
  it("clamps a crop that the 2% padding pushed off the page", async () => {
    await encodeRegionAsJpegBase64(blob(), {
      x: -50,
      y: -50,
      width: 4000,
      height: 5000,
    });
    expect(drawCalls[0]).toMatchObject({ sx: 0, sy: 0, sw: 3000, sh: 4000 });
  });

  it("rejects a crop that lies outside the bitmap instead of sending a sliver", async () => {
    await expect(
      encodeRegionAsJpegBase64(blob(), {
        x: 9000,
        y: 0,
        width: 100,
        height: 100,
      })
    ).rejects.toThrow(/crop/);
  });

  it("refuses the silent PNG fallback", async () => {
    // `toDataURL` falls back to PNG when JPEG is unsupported and says nothing
    // about it. The backend labels whatever arrives as JPEG, so PNG bytes
    // under that label are a broken attachment.
    toDataUrl.mockReturnValueOnce("data:image/png;base64,WRONG");
    await expect(encodeRegionAsJpegBase64(blob(), null)).rejects.toThrow(
      /JPEG/
    );
  });

  it("releases the decoded bitmap, including on failure", async () => {
    await encodeRegionAsJpegBase64(blob(), null);
    expect(close).toHaveBeenCalledTimes(1);

    // A batch of 20 pages that leaked its bitmaps would hold hundreds of
    // megabytes of decoded pixels until GC caught up.
    close.mockClear();
    toDataUrl.mockReturnValueOnce("data:image/png;base64,WRONG");
    await expect(encodeRegionAsJpegBase64(blob(), null)).rejects.toThrow();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("scales native source coordinates down to a clamped bitmap via sourceSize", async () => {
    // Simulates a >6000px scan (8000x10000 native) decoded into a clamped
    // 4000x5000 preview bitmap. A crop at native x=4000..6000 must land on
    // bitmap x=2000..3000 instead of throwing "outside the bitmap".
    bitmapSize = { width: 4000, height: 5000 };
    const crop = { x: 4000, y: 5000, width: 2000, height: 2500 };
    expect(
      scaleCropToBitmap(crop, { width: 8000, height: 10000 }, bitmapSize)
    ).toEqual({ x: 2000, y: 2500, width: 1000, height: 1250 });

    await encodeRegionAsJpegBase64(blob(), crop, {
      sourceSize: { width: 8000, height: 10000 },
    });
    expect(drawCalls[0]).toMatchObject({
      sx: 2000,
      sy: 2500,
      sw: 1000,
      sh: 1250,
    });
  });

  it("reuses a caller-owned ImageBitmap without closing it", () => {
    const bitmap = { width: 3000, height: 4000, close } as unknown as ImageBitmap;
    const out = encodeBitmapRegionAsJpegBase64(
      bitmap,
      { x: 300, y: 400, width: 600, height: 800 },
      { maxEdge: 400 }
    );
    expect(out.base64).toMatch(/^ENCODED/);
    expect(out.width).toBe(300);
    expect(out.height).toBe(400);
    expect(close).not.toHaveBeenCalled();
  });
});
