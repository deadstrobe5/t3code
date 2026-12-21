// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers, t3code/no-global-process-runtime -- plain Node, shared with scripts/medula/passar-tkcode.mjs, which runs without the server.
/**
 * Passing a chat to TK Code, sender side of contract version 1: bundle one Claude thread,
 * upload it over SSH into the receiver's inbox, return the claim URL. Node builtins only;
 * the receiver comes from `<state dir>/medula-tkcode.json`, the thread from a {@link SqlRunner}.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeZlib from "node:zlib";

import { claudeProjectFolder } from "./workers.ts";

export const MEDULA_TKCODE_PATH = "/api/medula/tkcode";
export const MEDULA_TKCODE_PASS_PATH = "/api/medula/tkcode/pass";
export const TKCODE_CONFIG_FILE = "medula-tkcode.json";
export const TKCODE_MANIFEST_VERSION = 1;

export const IMPORT_ID_PATTERN = /^[a-f0-9]{32}$/;
const SSH_HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]*$/;
const INBOX_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;

const GIT_TIMEOUT_MS = 15_000;
const SMALL_TIMEOUT_MS = 10_000;
/** Upload budget: a fixed minute plus one second per 256 KiB, a slow uplink's pace. */
const UPLOAD_BASE_TIMEOUT_MS = 60_000;
const UPLOAD_BYTES_PER_SECOND = 256 * 1024;
const STDERR_KEEP_BYTES = 2_000;

// ── Config ───────────────────────────────────────────────────────────

export interface TkCodeConfig {
  readonly sshHost: string;
  readonly inbox: string;
  readonly url: string;
}

function validInbox(value: string): boolean {
  if (value.length === 0 || value.startsWith("/") || value.startsWith("-")) return false;
  const segments = value.replace(/\/+$/, "").split("/");
  return segments.every(
    (segment) =>
      segment.length > 0 &&
      segment !== "." &&
      segment !== ".." &&
      !segment.startsWith("-") &&
      INBOX_SEGMENT_PATTERN.test(segment),
  );
}

function validUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "") return false;
  if (url.protocol === "https:") return url.hostname.length > 0;
  return url.protocol === "http:" && url.hostname === "localhost";
}

/** The config when every field is valid; null means "not configured". */
export function parseTkCodeConfig(raw: unknown): TkCodeConfig | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const { sshHost, inbox, url } = record;
  if (typeof sshHost !== "string" || !SSH_HOST_PATTERN.test(sshHost)) return null;
  if (typeof inbox !== "string" || !validInbox(inbox)) return null;
  if (typeof url !== "string" || !validUrl(url)) return null;
  return { sshHost, inbox: inbox.replace(/\/+$/, ""), url: url.replace(/\/+$/, "") };
}

export async function readTkCodeConfig(stateDir: string): Promise<TkCodeConfig | null> {
  try {
    const text = await NodeFSP.readFile(NodePath.join(stateDir, TKCODE_CONFIG_FILE), "utf8");
    return parseTkCodeConfig(JSON.parse(text));
  } catch {
    return null;
  }
}

export function newImportId(): string {
  return NodeCrypto.randomBytes(16).toString("hex");
}

export function claimUrl(config: TkCodeConfig, importId: string): string {
  return `${config.url}/import/${importId}`;
}

/** The single remote command of the contract, built only from validated values. */
export function remoteUploadCommand(config: TkCodeConfig, importId: string): string {
  if (!IMPORT_ID_PATTERN.test(importId)) throw new Error("invalid importId");
  const part = `${config.inbox}/${importId}.part`;
  const done = `${config.inbox}/${importId}`;
  return `umask 077; mkdir -p ${part} && tar -xf - -C ${part} && mv ${part} ${done}`;
}

// ── Errors ───────────────────────────────────────────────────────────

export type TkCodePassErrorCode =
  | "not_configured"
  | "thread_not_found"
  | "not_claude"
  | "no_session"
  | "transcript_not_found"
  | "transcript_empty"
  | "staging_failed"
  | "upload_failed"
  | "upload_timeout";

/** A refusal or failure whose message is a sentence the UI can show as it is. */
// oxlint-disable-next-line effecttsgo/extends-native-error -- plain Node code shared with a script; never enters an Effect failure channel.
export class TkCodePassError extends Error {
  readonly code: TkCodePassErrorCode;
  constructor(code: TkCodePassErrorCode, message: string) {
    super(message);
    this.name = "TkCodePassError";
    this.code = code;
  }
}

export function statusForPassError(code: TkCodePassErrorCode): number {
  switch (code) {
    case "thread_not_found":
    case "transcript_not_found":
      return 404;
    case "not_configured":
    case "not_claude":
    case "no_session":
    case "transcript_empty":
      return 409;
    case "upload_failed":
    case "upload_timeout":
      return 502;
    case "staging_failed":
      return 500;
  }
}

// ── Reading the thread ───────────────────────────────────────────────

/** Runs one SQL statement with `?` placeholders and returns its rows. */
export type SqlRunner = (
  sql: string,
  params: ReadonlyArray<string>,
) => Promise<ReadonlyArray<Record<string, unknown>>>;

export interface PassThread {
  readonly threadId: string;
  readonly title: string;
  readonly model: string | null;
  readonly sessionId: string;
  readonly cwd: string | null;
  readonly turnRunning: boolean;
}

const TERMINAL_RUN_STATUSES = ["completed", "failed", "cancelled", "interrupted", "rolled_back"];

export const THREAD_SQL = `SELECT title, payload_json, deleted_at, active_provider_thread_id
  FROM orchestration_v2_projection_threads WHERE thread_id = ?`;
export const PROVIDER_THREADS_SQL = `SELECT provider_thread_id, provider_session_id, driver, payload_json
  FROM orchestration_v2_projection_provider_threads WHERE thread_id = ? ORDER BY updated_at DESC`;
export const PROVIDER_SESSION_SQL = `SELECT model, payload_json
  FROM orchestration_v2_projection_provider_sessions WHERE provider_session_id = ?`;
export const RUNNING_RUN_SQL = `SELECT run_id FROM orchestration_v2_projection_runs
  WHERE thread_id = ? AND status NOT IN (${TERMINAL_RUN_STATUSES.map((s) => `'${s}'`).join(", ")})
  LIMIT 1`;

function parseJson(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const stringOr = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value : null;

export async function readPassThread(query: SqlRunner, threadId: string): Promise<PassThread> {
  const thread = (await query(THREAD_SQL, [threadId]))[0];
  if (thread === undefined || thread.deleted_at != null) {
    throw new TkCodePassError("thread_not_found", "Esta conversa já não existe.");
  }
  const threadPayload = parseJson(thread.payload_json);
  const providerThreads = await query(PROVIDER_THREADS_SQL, [threadId]);
  const active =
    providerThreads.find((row) => row.provider_thread_id === thread.active_provider_thread_id) ??
    providerThreads[0];
  if (active === undefined) {
    throw new TkCodePassError(
      "no_session",
      "Esta conversa ainda não tem sessão do Claude: manda-lhe uma mensagem primeiro.",
    );
  }
  const activePayload = parseJson(active.payload_json);
  const driver = stringOr(active.driver) ?? stringOr(activePayload.driver);
  if (driver !== "claudeAgent") {
    throw new TkCodePassError(
      "not_claude",
      "Só as conversas com o Claude podem passar para o TK Code.",
    );
  }
  const nativeRef = activePayload.nativeThreadRef as Record<string, unknown> | null | undefined;
  const sessionId = stringOr(nativeRef?.nativeId);
  if (sessionId === null || !/^[A-Za-z0-9-]+$/.test(sessionId)) {
    throw new TkCodePassError(
      "no_session",
      "Esta conversa ainda não tem sessão do Claude: manda-lhe uma mensagem primeiro.",
    );
  }
  const providerSessionId = stringOr(active.provider_session_id);
  const session =
    providerSessionId === null
      ? undefined
      : (await query(PROVIDER_SESSION_SQL, [providerSessionId]))[0];
  const sessionPayload = parseJson(session?.payload_json);
  const modelSelection = threadPayload.modelSelection as Record<string, unknown> | undefined;
  const running = await query(RUNNING_RUN_SQL, [threadId]);
  return {
    threadId,
    title: stringOr(thread.title) ?? stringOr(threadPayload.title) ?? "",
    model: stringOr(modelSelection?.model) ?? stringOr(session?.model) ?? null,
    sessionId,
    cwd: stringOr(sessionPayload.cwd) ?? stringOr(threadPayload.worktreePath),
    turnRunning: running.length > 0,
  };
}

// ── Finding the transcript ───────────────────────────────────────────

export interface TranscriptLocation {
  readonly file: string;
  /** The sibling `<sessionId>/` folder, when it exists. */
  readonly sidecarDir: string | null;
}

/** Claude homes to look in: the configured one first, then the default. */
export function claudeConfigDirs(env: NodeJS.ProcessEnv, homeDir: string): ReadonlyArray<string> {
  const dirs = [env.CLAUDE_CONFIG_DIR?.trim(), NodePath.join(homeDir, ".claude")]
    .filter((dir): dir is string => typeof dir === "string" && dir.length > 0)
    .map((dir) => NodePath.resolve(dir));
  return [...new Set(dirs)];
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await NodeFSP.stat(path)).isFile();
  } catch {
    return false;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await NodeFSP.stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * `<home>/projects/<cwd folder>/<sessionId>.jsonl`, or, when the cwd does not
 * name the folder (a moved worktree, a long path Claude shortened), the same
 * file in any project folder of those homes.
 */
export async function findTranscript(
  configDirs: ReadonlyArray<string>,
  cwd: string | null,
  sessionId: string,
): Promise<TranscriptLocation | null> {
  const name = `${sessionId}.jsonl`;
  const candidates: string[] = [];
  if (cwd !== null) {
    for (const dir of configDirs) {
      candidates.push(NodePath.join(dir, "projects", claudeProjectFolder(cwd), name));
    }
  }
  for (const file of candidates) {
    if (await isFile(file)) return withSidecar(file, sessionId);
  }
  for (const dir of configDirs) {
    const projects = NodePath.join(dir, "projects");
    let folders: string[];
    try {
      folders = await NodeFSP.readdir(projects);
    } catch {
      continue;
    }
    for (const folder of folders) {
      const file = NodePath.join(projects, folder, name);
      if (await isFile(file)) return withSidecar(file, sessionId);
    }
  }
  return null;
}

async function withSidecar(file: string, sessionId: string): Promise<TranscriptLocation> {
  const sidecar = NodePath.join(NodePath.dirname(file), sessionId);
  return { file, sidecarDir: (await isDirectory(sidecar)) ? sidecar : null };
}

/** The cwd the transcript itself records, for a thread whose session has none. */
async function cwdFromTranscript(file: string): Promise<string | null> {
  const head = await readRange(file, 0, 256 * 1024);
  for (const line of head.toString("utf8").split("\n")) {
    try {
      const cwd = (JSON.parse(line) as { cwd?: unknown }).cwd;
      if (typeof cwd === "string" && cwd.length > 0) return cwd;
    } catch {
      // A cut last line, or not JSON.
    }
  }
  return null;
}

async function readRange(file: string, start: number, length: number): Promise<Buffer> {
  const handle = await NodeFSP.open(file, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

// ── Snapshot of the transcript ───────────────────────────────────────

/** End of the last complete line at or before `size` (0 when there is none). */
export async function lastCompleteLineEnd(file: string, size: number): Promise<number> {
  const chunk = 64 * 1024;
  let end = size;
  while (end > 0) {
    const start = Math.max(0, end - chunk);
    const buffer = await readRange(file, start, end - start);
    const index = buffer.lastIndexOf(0x0a);
    if (index >= 0) return start + index + 1;
    end = start;
  }
  return 0;
}

/**
 * Gzips the transcript as it was when the copy started: up to the size seen
 * then, cut after the last complete line, since the session may be appending
 * while this reads. Streams; the file is never held in memory.
 */
export async function snapshotTranscript(
  source: string,
  destination: string,
  hooks?: { readonly afterSized?: () => Promise<void> | void },
): Promise<number> {
  const size = (await NodeFSP.stat(source)).size;
  await hooks?.afterSized?.();
  const cut = await lastCompleteLineEnd(source, size);
  if (cut === 0) {
    throw new TkCodePassError("transcript_empty", "A transcrição desta conversa está vazia.");
  }
  await NodeStreamPromises.pipeline(
    NodeFS.createReadStream(source, { start: 0, end: cut - 1 }),
    NodeZlib.createGzip(),
    NodeFS.createWriteStream(destination, { mode: 0o600 }),
  );
  return cut;
}

// ── Repositories ─────────────────────────────────────────────────────

export interface RepositoryInfo {
  readonly root: string;
  readonly relativeCwd: string;
  readonly remotes: ReadonlyArray<{ readonly name: string; readonly url: string }>;
  readonly branch: string | null;
  readonly head: string | null;
  readonly dirtyFiles: number;
  readonly unpushedCommits: number | null;
}

function run(
  file: string,
  args: ReadonlyArray<string>,
  options: { readonly timeoutMs: number; readonly env?: NodeJS.ProcessEnv },
): Promise<string | null> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      file,
      [...args],
      {
        timeout: options.timeoutMs,
        maxBuffer: 64 * 1024 * 1024,
        encoding: "utf8",
        ...(options.env ? { env: options.env } : {}),
      },
      (error, stdout) => resolve(error ? null : stdout),
    );
  });
}

const git = (dir: string, args: ReadonlyArray<string>) =>
  run("git", ["-C", dir, ...args], {
    timeoutMs: GIT_TIMEOUT_MS,
    // Never a credential prompt from a background call.
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
  });

/** A remote URL without any user or password it may carry. */
export function redactRemoteUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.username === "" && parsed.password === "") return url;
    if (!/^(https?|ssh|git):$/.test(parsed.protocol)) return url;
    if (parsed.protocol === "ssh:" && parsed.password === "") return url;
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return url;
  }
}

async function repositoryAt(root: string, cwd: string): Promise<RepositoryInfo> {
  const [remotesOut, branchOut, headOut, statusOut, aheadOut] = await Promise.all([
    git(root, ["remote", "-v"]),
    git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]),
    git(root, ["status", "--porcelain"]),
    git(root, ["rev-list", "--count", "@{upstream}..HEAD"]),
  ]);
  const remotes = new Map<string, string>();
  for (const line of (remotesOut ?? "").split("\n")) {
    const match = /^(\S+)\t(.+?) \((fetch|push)\)$/.exec(line);
    if (match && !remotes.has(match[1]!)) remotes.set(match[1]!, redactRemoteUrl(match[2]!));
  }
  const relative = NodePath.relative(root, cwd);
  const ahead = aheadOut === null ? Number.NaN : Number.parseInt(aheadOut.trim(), 10);
  return {
    root,
    relativeCwd: relative.split(NodePath.sep).join("/"),
    remotes: [...remotes].map(([name, url]) => ({ name, url })),
    branch: branchOut?.trim() || null,
    head: headOut?.trim() || null,
    dirtyFiles: (statusOut ?? "").split("\n").filter((line) => line.length > 0).length,
    unpushedCommits: Number.isFinite(ahead) ? ahead : null,
  };
}

/**
 * The repository holding `cwd`, then each one enclosing it, outward. Empty
 * when `cwd` is in none or no longer exists.
 */
export async function describeRepositories(cwd: string | null): Promise<RepositoryInfo[]> {
  if (cwd === null) return [];
  let real: string;
  try {
    real = await NodeFSP.realpath(cwd);
  } catch {
    return [];
  }
  const repositories: RepositoryInfo[] = [];
  const seen = new Set<string>();
  let dir = real;
  for (;;) {
    const top = (await git(dir, ["rev-parse", "--show-toplevel"]))?.trim();
    if (!top || seen.has(top)) break;
    seen.add(top);
    const root = await NodeFSP.realpath(top).catch(() => top);
    repositories.push(await repositoryAt(root, real));
    const parent = NodePath.dirname(root);
    if (parent === root) break;
    dir = parent;
  }
  return repositories;
}

// ── Manifest ─────────────────────────────────────────────────────────

export interface PassSource {
  readonly appVersion: string;
  readonly machine: string;
  readonly environmentId: string | null;
}

export function buildManifest(input: {
  readonly source: PassSource;
  readonly thread: PassThread;
  readonly cwd: string;
  readonly repositories: ReadonlyArray<RepositoryInfo>;
  readonly transcriptBytes: number;
  readonly exportedAt: Date;
}) {
  return {
    version: TKCODE_MANIFEST_VERSION,
    source: {
      app: "t3code",
      appVersion: input.source.appVersion,
      machine: input.source.machine,
      environmentId: input.source.environmentId,
      threadId: input.thread.threadId,
    },
    title: input.thread.title,
    provider: {
      driver: "claudeAgent",
      sessionId: input.thread.sessionId,
      model: input.thread.model,
    },
    cwd: input.cwd,
    repositories: input.repositories,
    turnRunning: input.thread.turnRunning,
    exportedAt: input.exportedAt.toISOString(),
    transcript: { bytes: input.transcriptBytes },
  };
}

export type PassManifest = ReturnType<typeof buildManifest>;

/** The machine's name as its owner sees it (macOS ComputerName), else the hostname. */
export async function machineName(): Promise<string> {
  if (NodeOS.platform() === "darwin") {
    const name = (
      await run("scutil", ["--get", "ComputerName"], { timeoutMs: SMALL_TIMEOUT_MS })
    )?.trim();
    if (name) return name;
  }
  return NodeOS.hostname();
}

export async function readEnvironmentId(stateDir: string): Promise<string | null> {
  try {
    return (
      (await NodeFSP.readFile(NodePath.join(stateDir, "environment-id"), "utf8")).trim() || null
    );
  } catch {
    return null;
  }
}

// ── Staging ──────────────────────────────────────────────────────────

export interface StagedBundle {
  readonly dir: string;
  readonly manifest: PassManifest;
  readonly files: ReadonlyArray<{ readonly name: string; readonly bytes: number }>;
  readonly bytes: number;
}

const tarEnv = () => ({ ...process.env, COPYFILE_DISABLE: "1" });

export async function stageBundle(input: {
  readonly source: PassSource;
  readonly thread: PassThread;
  readonly transcript: TranscriptLocation;
  readonly now?: Date;
}): Promise<StagedBundle> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-tkcode-"));
  try {
    const transcriptBytes = await snapshotTranscript(
      input.transcript.file,
      NodePath.join(dir, "transcript.jsonl.gz"),
    );
    if (input.transcript.sidecarDir !== null) {
      const out = await run(
        "tar",
        ["-czf", NodePath.join(dir, "sidecar.tar.gz"), "-C", input.transcript.sidecarDir, "."],
        { timeoutMs: 10 * 60_000, env: tarEnv() },
      );
      if (out === null) {
        throw new TkCodePassError(
          "staging_failed",
          "Não consegui empacotar os ficheiros auxiliares desta conversa.",
        );
      }
    }
    const cwd = input.thread.cwd ?? (await cwdFromTranscript(input.transcript.file)) ?? "";
    const manifest = buildManifest({
      source: input.source,
      thread: input.thread,
      cwd,
      repositories: await describeRepositories(cwd || null),
      transcriptBytes,
      exportedAt: input.now ?? new Date(),
    });
    await NodeFSP.writeFile(
      NodePath.join(dir, "manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      { mode: 0o600 },
    );
    const files = [];
    for (const name of (await NodeFSP.readdir(dir)).toSorted()) {
      files.push({ name, bytes: (await NodeFSP.stat(NodePath.join(dir, name))).size });
    }
    return { dir, manifest, files, bytes: files.reduce((sum, file) => sum + file.bytes, 0) };
  } catch (error) {
    await NodeFSP.rm(dir, { recursive: true, force: true });
    if (error instanceof TkCodePassError) throw error;
    throw new TkCodePassError(
      "staging_failed",
      `Não consegui preparar a conversa para enviar (${String((error as Error)?.message ?? error)}).`,
    );
  }
}

// ── Upload ───────────────────────────────────────────────────────────

export function uploadTimeoutMs(bytes: number): number {
  return UPLOAD_BASE_TIMEOUT_MS + Math.ceil(bytes / UPLOAD_BYTES_PER_SECOND) * 1000;
}

/**
 * `tar -cf - -C <staging> . | ssh -o BatchMode=yes -o ConnectTimeout=10 <host> '<remote>'`,
 * both spawned without a shell. Resolves when ssh exits 0.
 */
export function uploadBundle(input: {
  readonly config: TkCodeConfig;
  readonly importId: string;
  readonly stagingDir: string;
  readonly timeoutMs: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const remote = remoteUploadCommand(input.config, input.importId);
  const env = { ...(input.env ?? process.env), COPYFILE_DISABLE: "1" };
  return new Promise((resolve, reject) => {
    const tar = NodeChildProcess.spawn("tar", ["-cf", "-", "-C", input.stagingDir, "."], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const ssh = NodeChildProcess.spawn(
      "ssh",
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", input.config.sshHost, remote],
      { env, stdio: ["pipe", "ignore", "pipe"] },
    );
    let stderr = "";
    const keep = (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_KEEP_BYTES);
    };
    ssh.stderr.on("data", keep);
    tar.stderr.on("data", keep);
    tar.stdout.pipe(ssh.stdin);
    // ssh closing early would otherwise surface as an unhandled EPIPE.
    ssh.stdin.on("error", () => undefined);
    tar.stdout.on("error", () => undefined);

    let settled = false;
    let tarCode: number | null | undefined;
    let sshCode: number | null | undefined;
    const finish = (error: TkCodePassError | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        tar.kill("SIGKILL");
        ssh.kill("SIGKILL");
        reject(error);
      } else {
        resolve();
      }
    };
    const timer = setTimeout(
      () =>
        finish(
          new TkCodePassError(
            "upload_timeout",
            "O envio para o TK Code demorou demasiado e foi cancelado.",
          ),
        ),
      input.timeoutMs,
    );
    const failed = (detail: string) =>
      new TkCodePassError(
        "upload_failed",
        `Não consegui enviar a conversa para o TK Code${detail ? `: ${detail}` : "."}`,
      );
    const lastLine = () =>
      stderr
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .at(-1) ?? "";
    const check = () => {
      if (tarCode === undefined || sshCode === undefined) return;
      if (tarCode !== 0) return finish(failed(lastLine() || "o empacotamento falhou."));
      if (sshCode !== 0) return finish(failed(lastLine()));
      finish(null);
    };
    tar.on("error", (error) => finish(failed(error.message)));
    ssh.on("error", (error) => finish(failed(error.message)));
    tar.on("close", (code) => {
      tarCode = code;
      check();
    });
    ssh.on("close", (code) => {
      sshCode = code;
      // ssh gone before tar finished: tar would block on a full pipe forever.
      if (tarCode === undefined && code !== 0) tar.kill("SIGKILL");
      check();
    });
  });
}

// ── The whole pass ───────────────────────────────────────────────────

export interface PassResult {
  readonly importId: string;
  readonly url: string;
  readonly bytes: number;
  readonly turnRunning: boolean;
}

export type PassLog = (event: string, fields: Record<string, unknown>) => void;

export interface PassOptions {
  readonly stateDir: string;
  readonly threadId: string;
  readonly query: SqlRunner;
  readonly appVersion: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly log?: PassLog;
}

/** Reads the thread and builds its bundle in a staging folder the caller must remove. */
export async function prepareTkCodePass(options: PassOptions): Promise<{
  readonly thread: PassThread;
  readonly transcript: TranscriptLocation;
  readonly bundle: StagedBundle;
}> {
  const env = options.env ?? process.env;
  const thread = await readPassThread(options.query, options.threadId);
  const transcript = await findTranscript(
    claudeConfigDirs(env, options.homeDir ?? NodeOS.homedir()),
    thread.cwd,
    thread.sessionId,
  );
  if (transcript === null) {
    throw new TkCodePassError(
      "transcript_not_found",
      "Não encontrei a transcrição do Claude desta conversa neste computador.",
    );
  }
  const source: PassSource = {
    appVersion: options.appVersion,
    machine: await machineName(),
    environmentId: await readEnvironmentId(options.stateDir),
  };
  const bundle = await stageBundle({ source, thread, transcript });
  return { thread, transcript, bundle };
}

export async function passThreadToTkCode(options: PassOptions): Promise<PassResult> {
  const startedAt = Date.now();
  const log = options.log ?? (() => undefined);
  const config = await readTkCodeConfig(options.stateDir);
  if (config === null) {
    const error = new TkCodePassError(
      "not_configured",
      "A passagem para o TK Code não está configurada neste computador.",
    );
    log("medula.tkcode.pass.stopped", { threadId: options.threadId, reason: error.code });
    throw error;
  }
  let staged: Awaited<ReturnType<typeof prepareTkCodePass>> | null = null;
  try {
    staged = await prepareTkCodePass(options);
    const importId = newImportId();
    log("medula.tkcode.pass.start", {
      threadId: options.threadId,
      sessionId: staged.thread.sessionId,
      bytes: staged.bundle.bytes,
      transcriptBytes: staged.bundle.manifest.transcript.bytes,
      importId,
    });
    await uploadBundle({
      config,
      importId,
      stagingDir: staged.bundle.dir,
      timeoutMs: uploadTimeoutMs(staged.bundle.bytes),
      ...(options.env ? { env: options.env } : {}),
    });
    log("medula.tkcode.pass.done", { importId, durationMs: Date.now() - startedAt });
    return {
      importId,
      url: claimUrl(config, importId),
      bytes: staged.bundle.bytes,
      turnRunning: staged.thread.turnRunning,
    };
  } catch (error) {
    log("medula.tkcode.pass.stopped", {
      threadId: options.threadId,
      durationMs: Date.now() - startedAt,
      reason: error instanceof TkCodePassError ? error.code : "internal",
      message: (error as Error)?.message,
    });
    throw error;
  } finally {
    if (staged !== null) await NodeFSP.rm(staged.bundle.dir, { recursive: true, force: true });
  }
}
