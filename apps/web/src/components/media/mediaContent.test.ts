import { afterEach, expect, it, vi } from "vite-plus/test";

import { readMediaPng } from "./mediaContent";

const PNG_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

it("copies a data URL image without fetching it", async () => {
  // The desktop renderer's connect-src rejects data: URLs the way fetch rejects a CORS failure.
  using fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
  const src = `data:image/png;base64,${btoa(String.fromCharCode(...PNG_BYTES))}`;

  const png = await readMediaPng(src);

  expect(fetch).not.toHaveBeenCalled();
  expect(png.type).toBe("image/png");
  expect([...new Uint8Array(await png.arrayBuffer())]).toEqual(PNG_BYTES);
});

it("reads media the renderer cannot fetch through the desktop main process", async () => {
  using fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
  const readMedia = vi.fn().mockResolvedValue({
    status: 200,
    mimeType: "image/png",
    data: new Uint8Array(PNG_BYTES),
  });
  vi.stubGlobal("window", { desktopBridge: { readMedia } });
  try {
    const png = await readMediaPng("https://example.com/image.png");

    expect(fetch).toHaveBeenCalledOnce();
    expect(readMedia).toHaveBeenCalledWith("https://example.com/image.png");
    expect([...new Uint8Array(await png.arrayBuffer())]).toEqual(PNG_BYTES);
  } finally {
    vi.unstubAllGlobals();
  }
});

afterEach(() => vi.unstubAllGlobals());

it("falls back to the next source when a fetch gets no response", async () => {
  const png = new Blob(["png"], { type: "image/png" });
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValueOnce(new Response(png));
  vi.stubGlobal("fetch", fetch);

  const blob = await readMediaPng(["http://unreachable.test/a.png", "http://shown.test/a.png"]);

  expect(blob.type).toBe("image/png");
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    "http://unreachable.test/a.png",
    "http://shown.test/a.png",
  ]);
});

it("does not retry past an HTTP error", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response("gone", { status: 404 }));
  vi.stubGlobal("fetch", fetch);

  await expect(readMediaPng(["http://a.test/x.png", "http://b.test/x.png"])).rejects.toThrow(
    "HTTP 404",
  );
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("reports the network failure when no source answers", async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

  await expect(readMediaPng(["http://a.test/x.png", "http://a.test/x.png"])).rejects.toThrow(
    "could not be fetched",
  );
});
