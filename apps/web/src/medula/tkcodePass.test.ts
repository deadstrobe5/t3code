import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  TKCODE_PASS_MENU_ID,
  passThreadToTkCode,
  resetTkCodeStateForTests,
  setTkCodePassDepsForTests,
  tkCodePassMenuItems,
  useTkCodeStore,
  type TkCodePassResult,
} from "./tkcodePass";

const RESULT: TkCodePassResult = {
  importId: "a".repeat(32),
  url: `https://tk.example/import/${"a".repeat(32)}`,
  bytes: 2 * 1024 * 1024,
  turnRunning: false,
};

afterEach(() => {
  setTkCodePassDepsForTests(null);
  resetTkCodeStateForTests();
});

describe("passThreadToTkCode", () => {
  it("opens the claim URL once and offers to open it again", async () => {
    let release: (value: TkCodePassResult) => void = () => undefined;
    const post = vi.fn(
      () =>
        new Promise<TkCodePassResult>((resolve) => {
          release = resolve;
        }),
    );
    const open = vi.fn();
    const notify = vi.fn();
    setTkCodePassDepsForTests({ post, open, notify });

    const first = passThreadToTkCode("t-1");
    expect(useTkCodeStore.getState().passing["t-1"]).toBe(true);
    await passThreadToTkCode("t-1");
    expect(post).toHaveBeenCalledTimes(1);
    release(RESULT);
    await first;

    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(RESULT.url);
    expect(useTkCodeStore.getState().passing["t-1"]).toBeUndefined();
    const toast = notify.mock.calls[0]![0];
    expect(toast).toMatchObject({ type: "success", title: "Conversa passada para o TK Code" });
    expect(toast.description).toContain("2,0 MB");
    toast.actionProps.onClick();
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("shows the server's sentence and opens nothing on error", async () => {
    const open = vi.fn();
    const notify = vi.fn();
    setTkCodePassDepsForTests({
      post: async () => ({ error: "Só as conversas com o Claude podem passar para o TK Code." }),
      open,
      notify,
    });
    await passThreadToTkCode("t-2");
    expect(open).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith({
      type: "error",
      title: "Não passou para o TK Code",
      description: "Só as conversas com o Claude podem passar para o TK Code.",
    });
    expect(useTkCodeStore.getState().passing).toEqual({});
  });

  it("turns a network failure into a sentence", async () => {
    const notify = vi.fn();
    setTkCodePassDepsForTests({ post: () => Promise.reject(new Error("offline")), notify });
    await passThreadToTkCode("t-3");
    expect(notify.mock.calls[0]![0].description).toBe(
      "Não consegui falar com o servidor (offline).",
    );
  });
});

describe("tkCodePassMenuItems", () => {
  it("adds the entry only when available", () => {
    expect(tkCodePassMenuItems(false)).toEqual([]);
    expect(tkCodePassMenuItems(undefined)).toEqual([]);
    expect(tkCodePassMenuItems(true, "square-arrow-out-up-right")).toEqual([
      {
        id: TKCODE_PASS_MENU_ID,
        label: "Passar para o TK Code",
        icon: "square-arrow-out-up-right",
      },
    ]);
  });
});
