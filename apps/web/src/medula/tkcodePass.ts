// oxlint-disable t3code/no-untranslated-copy -- the fork's own UI is Portuguese of Portugal, kept out of the upstream i18n catalogue.
/**
 * Passing a chat to TK Code: the primary server copies the thread over SSH and returns the
 * receiver's claim URL, which opens in the default browser. The local chat stays as it is.
 */
import type { EnvironmentId } from "@t3tools/contracts";
import { create } from "zustand";

import { toastManager } from "~/components/ui/toast";
import { readDesktopPrimaryBearerToken } from "~/environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "~/environments/primary/target";
import { readLocalApi } from "~/localApi";
import { readPrimaryEnvironmentId } from "~/state/environments";

import { getPrimaryJson } from "./medulaWorkerModel";

export { TKCODE_PASS_LABEL, TKCODE_PASS_MENU_ID, tkCodePassMenuItems } from "./tkcodePassMenu";

export interface TkCodePassResult {
  readonly importId: string;
  readonly url: string;
  readonly bytes: number;
  readonly turnRunning: boolean;
}

interface TkCodeState {
  /** null until the server answered. */
  readonly configured: boolean | null;
  readonly passing: Readonly<Record<string, true>>;
}

export const useTkCodeStore = create<TkCodeState>()(() => ({ configured: null, passing: {} }));

export interface TkCodePassDeps {
  readonly fetchStatus: () => Promise<{ readonly configured: boolean }>;
  readonly post: (threadId: string) => Promise<TkCodePassResult | { readonly error: string }>;
  readonly open: (url: string) => void;
  readonly notify: (toast: Parameters<typeof toastManager.add>[0]) => void;
}

function openExternal(url: string) {
  const api = readLocalApi();
  if (api) {
    void api.shell.openExternal(url).catch(() => window.open(url, "_blank", "noopener"));
    return;
  }
  window.open(url, "_blank", "noopener");
}

async function postPass(threadId: string): Promise<TkCodePassResult | { readonly error: string }> {
  const url = resolvePrimaryEnvironmentHttpUrl("/api/medula/tkcode/pass");
  const sameOrigin = window.desktopBridge === undefined && new URL(url).origin === location.origin;
  const token = sameOrigin ? null : await readDesktopPrimaryBearerToken();
  const response = await fetch(url, {
    method: "POST",
    credentials: sameOrigin ? "include" : "omit",
    cache: "no-store",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ threadId }),
  });
  const body = (await response.json().catch(() => null)) as
    | (Partial<TkCodePassResult> & { readonly error?: unknown })
    | null;
  if (body && typeof body.error === "string") return { error: body.error };
  if (!response.ok || !body || typeof body.url !== "string") {
    return { error: `O servidor recusou a passagem (HTTP ${response.status}).` };
  }
  return body as TkCodePassResult;
}

const defaultDeps: TkCodePassDeps = {
  fetchStatus: () => getPrimaryJson<{ configured: boolean }>("/api/medula/tkcode"),
  post: postPass,
  open: openExternal,
  notify: (toast) => {
    toastManager.add(toast);
  },
};

let deps = defaultDeps;

/** Tests only: replace the network, browser and toast edges. */
export function setTkCodePassDepsForTests(next: Partial<TkCodePassDeps> | null): void {
  deps = next === null ? defaultDeps : { ...defaultDeps, ...next };
}

let statusRequest: Promise<void> | null = null;

/** Asks the server once whether passing is configured; later calls reuse the answer. */
export function ensureTkCodeStatus(): Promise<void> {
  statusRequest ??= deps.fetchStatus().then(
    (status) => useTkCodeStore.setState({ configured: status.configured === true }),
    () => {
      // Asked again on the next call: the server may only be starting.
      statusRequest = null;
      useTkCodeStore.setState({ configured: false });
    },
  );
  return statusRequest;
}

/** Tests only: forget the cached answer and any pass in flight. */
export function resetTkCodeStateForTests(): void {
  statusRequest = null;
  useTkCodeStore.setState({ configured: null, passing: {} });
}

/** Only threads of this machine's own server can be passed: the upload runs there. */
export function canPassToTkCode(environmentId: EnvironmentId | null | undefined): boolean {
  void ensureTkCodeStatus();
  return (
    useTkCodeStore.getState().configured === true &&
    environmentId != null &&
    environmentId === readPrimaryEnvironmentId()
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(".", ",")} MB`;
}

/** Passes one thread; a second call for the same thread while one runs does nothing. */
export async function passThreadToTkCode(threadId: string): Promise<void> {
  if (useTkCodeStore.getState().passing[threadId]) return;
  useTkCodeStore.setState((state) => ({ passing: { ...state.passing, [threadId]: true } }));
  try {
    const result = await deps.post(threadId).catch((error: unknown) => ({
      error: `Não consegui falar com o servidor (${error instanceof Error ? error.message : String(error)}).`,
    }));
    if ("error" in result) {
      deps.notify({ type: "error", title: "Não passou para o TK Code", description: result.error });
      return;
    }
    deps.open(result.url);
    deps.notify({
      type: "success",
      title: "Conversa passada para o TK Code",
      description: result.turnRunning
        ? `Copiada com o turno ainda a correr (${formatBytes(result.bytes)}). A conversa daqui continua igual.`
        : `Copiada (${formatBytes(result.bytes)}). A conversa daqui continua igual.`,
      actionProps: { children: "Abrir de novo", onClick: () => deps.open(result.url) },
    });
  } finally {
    useTkCodeStore.setState((state) => {
      const { [threadId]: _done, ...passing } = state.passing;
      return { passing };
    });
  }
}
