import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { render } from "../../test/render";
import { TkCodePassControl } from "./TkCodePassButton";
import {
  ensureTkCodeStatus,
  resetTkCodeStateForTests,
  setTkCodePassDepsForTests,
  useTkCodeStore,
  type TkCodePassDeps,
  type TkCodePassResult,
} from "./tkcodePass";

const RESULT: TkCodePassResult = {
  importId: "b".repeat(32),
  url: `https://tk.example/import/${"b".repeat(32)}`,
  bytes: 4096,
  turnRunning: true,
};

/** Fake edges for one test, restored when it ends. */
function fakeDeps(deps: Partial<TkCodePassDeps>): Disposable {
  setTkCodePassDepsForTests(deps);
  return {
    [Symbol.dispose]: () => {
      setTkCodePassDepsForTests(null);
      resetTkCodeStateForTests();
    },
  };
}

const button = (container: HTMLElement) =>
  container.querySelector<HTMLButtonElement>('button[aria-label="Passar para o TK Code"]');

describe("TkCodePassControl", () => {
  it("stays hidden when passing is not configured", async () => {
    const fetchStatus = vi.fn(async () => ({ configured: false }));
    using _deps = fakeDeps({ fetchStatus });
    await using screen = await render(<TkCodePassControl threadId="t-1" />);
    await ensureTkCodeStatus();
    expect(fetchStatus).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(useTkCodeStore.getState().configured).toBe(false));
    expect(button(screen.container)).toBeNull();
  });

  it("spins while passing, ignores a second click and opens the URL once", async () => {
    let release: (value: TkCodePassResult) => void = () => undefined;
    const post = vi.fn(
      () =>
        new Promise<TkCodePassResult>((resolve) => {
          release = resolve;
        }),
    );
    const open = vi.fn();
    const notify = vi.fn();
    using _deps = fakeDeps({ fetchStatus: async () => ({ configured: true }), post, open, notify });
    await using screen = await render(<TkCodePassControl threadId="t-1" />);
    await vi.waitFor(() => expect(button(screen.container)).not.toBeNull());

    await userEvent.click(button(screen.container)!);
    await vi.waitFor(() => expect(button(screen.container)!.dataset.tkcodePass).toBe("passing"));
    expect(
      button(screen.container)!.querySelector(".motion-safe\\:visible-animate-spin"),
    ).not.toBeNull();
    await userEvent.click(button(screen.container)!);
    expect(post).toHaveBeenCalledTimes(1);

    release(RESULT);
    await vi.waitFor(() => expect(button(screen.container)!.dataset.tkcodePass).toBe("idle"));
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(RESULT.url);
    expect(notify.mock.calls[0]![0].description).toContain("turno ainda a correr");
  });

  it("shows the server's sentence when the pass is refused", async () => {
    const open = vi.fn();
    const notify = vi.fn();
    using _deps = fakeDeps({
      fetchStatus: async () => ({ configured: true }),
      post: async () => ({ error: "Esta conversa já não existe." }),
      open,
      notify,
    });
    await using screen = await render(<TkCodePassControl threadId="t-9" />);
    await vi.waitFor(() => expect(button(screen.container)).not.toBeNull());
    await userEvent.click(button(screen.container)!);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    expect(notify.mock.calls[0]![0]).toMatchObject({
      type: "error",
      description: "Esta conversa já não existe.",
    });
    expect(open).not.toHaveBeenCalled();
  });
});
