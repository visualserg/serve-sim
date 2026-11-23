import { describe, expect, test } from "bun:test";
import { imageSize } from "../fork/image-size";

/** Minimal PNG: signature, then an IHDR chunk carrying the size. */
function png(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

/** Minimal JPEG: SOI, an APP0 segment to skip, then the frame header. */
function jpeg(width: number, height: number, sof = 0xc0): Uint8Array {
  const app0 = [0xff, 0xe0, 0x00, 0x06, 0x4a, 0x46, 0x49, 0x46];
  const frame = [0xff, sof, 0x00, 0x0b, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x01, 0x01, 0x11, 0x00];
  return new Uint8Array([0xff, 0xd8, ...app0, ...frame]);
}

describe("imageSize", () => {
  test("reads a PNG's size from its header", () => {
    expect(imageSize(png(822, 1247))).toEqual({ width: 822, height: 1247 });
  });

  test("reads a baseline JPEG's size past the segments before the frame", () => {
    expect(imageSize(jpeg(4011, 6016))).toEqual({ width: 4011, height: 6016 });
  });

  test("reads a progressive JPEG too", () => {
    expect(imageSize(jpeg(300, 200, 0xc2))).toEqual({ width: 300, height: 200 });
  });

  test("skips the DHT marker, which sits in the frame-marker range", () => {
    const dht = [0xff, 0xc4, 0x00, 0x03, 0x00];
    const bytes = jpeg(10, 20);
    const withDht = new Uint8Array([...bytes.slice(0, 2), ...dht, ...bytes.slice(2)]);
    expect(imageSize(withDht)).toEqual({ width: 10, height: 20 });
  });

  test("anything else is unknown", () => {
    expect(imageSize(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(imageSize(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]))).toBeNull();
    expect(imageSize(png(822, 1247).slice(0, 20))).toBeNull();
  });
});
