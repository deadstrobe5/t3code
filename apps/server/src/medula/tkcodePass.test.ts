// oxlint-disable effecttsgo/node-builtin-import -- fixtures drive git, tar and a fake ssh directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  TKCODE_CONFIG_FILE,
  TkCodePassError,
  describeRepositories,
  parseTkCodeConfig,
  passThreadToTkCode,
  readPassThread,
  readTkCodeConfig,
  redactRemoteUrl,
  remoteUploadCommand,
  snapshotTranscript,
  uploadBundle,
  type SqlRunner,
} from "./tkcodePass.ts";

const tmp = (prefix = "tkcode-test-") =>
  NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();
const commit = (cwd: string, file: string) => {
  NodeFS.writeFileSync(NodePath.join(cwd, file), `${file}\n`);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", file);
};

const config = {
  sshHost: "tk-team",
  inbox: ".tkcode/userdata/import-inbox",
  url: "https://tk.example",
};

describe("parseTkCodeConfig", () => {
  it("accepts a valid config and trims trailing slashes", () => {
    expect(parseTkCodeConfig({ ...config, url: "https://tk.example/", inbox: "a/b/" })).toEqual({
      sshHost: "tk-team",
      inbox: "a/b",
      url: "https://tk.example",
    });
    expect(parseTkCodeConfig({ ...config, sshHost: "node@10.0.0.2" })).not.toBeNull();
    expect(parseTkCodeConfig({ ...config, url: "http://localhost:3000" })).not.toBeNull();
  });

  it.each([
    ["sshHost", "-oProxyCommand=x"],
    ["sshHost", "host name"],
    ["sshHost", "host;rm"],
    ["sshHost", ""],
    ["sshHost", 7],
    ["inbox", "/abs/inbox"],
    ["inbox", "-inbox"],
    ["inbox", "a/../b"],
    ["inbox", "a/-b"],
    ["inbox", "a b"],
    ["inbox", "a;b"],
    ["inbox", "$HOME/x"],
    ["inbox", ""],
    ["inbox", "a//b"],
    ["url", "http://tk.example"],
    ["url", "ftp://tk.example"],
    ["url", "https://user:pw@tk.example"],
    ["url", "not a url"],
    ["url", undefined],
  ])("refuses %s = %j", (field, value) => {
    expect(parseTkCodeConfig({ ...config, [field]: value })).toBeNull();
  });

  it("treats an absent or broken file as not configured", async () => {
    const dir = tmp();
    expect(await readTkCodeConfig(dir)).toBeNull();
    NodeFS.writeFileSync(NodePath.join(dir, TKCODE_CONFIG_FILE), "{not json");
    expect(await readTkCodeConfig(dir)).toBeNull();
    NodeFS.writeFileSync(NodePath.join(dir, TKCODE_CONFIG_FILE), JSON.stringify(config));
    expect(await readTkCodeConfig(dir)).toEqual(config);
  });
});

describe("remoteUploadCommand", () => {
  it("is the contract's command", () => {
    const id = "0123456789abcdef0123456789abcdef";
    const part = `.tkcode/userdata/import-inbox/${id}.part`;
    expect(remoteUploadCommand(config, id)).toBe(
      `umask 077; mkdir -p ${part} && tar -xf - -C ${part} && mv ${part} .tkcode/userdata/import-inbox/${id}`,
    );
    expect(() => remoteUploadCommand(config, "../x")).toThrow();
  });
});

describe("describeRepositories", () => {
  it("lists the containing repository, then each enclosing one", async () => {
    const outer = tmp();
    git(outer, "init", "-q", "-b", "main");
    git(outer, "remote", "add", "origin", "git@example.invalid:team/outer.git");
    git(outer, "remote", "add", "mirror", "https://user:secret@example.invalid/outer.git");
    commit(outer, "a.txt");
    const upstream = tmp();
    git(upstream, "init", "-q", "--bare");
    git(outer, "remote", "add", "up", upstream);
    git(outer, "push", "-q", "up", "main");
    git(outer, "branch", "-q", "--set-upstream-to=up/main");
    commit(outer, "b.txt");

    const inner = NodePath.join(outer, "inner");
    NodeFS.mkdirSync(inner);
    git(inner, "init", "-q", "-b", "work");
    commit(inner, "one.txt");
    commit(inner, "two.txt");
    git(inner, "checkout", "-q", "--detach", "HEAD~1");
    NodeFS.writeFileSync(NodePath.join(inner, "one.txt"), "changed\n");
    NodeFS.writeFileSync(NodePath.join(inner, "new.txt"), "new\n");
    const cwd = NodePath.join(inner, "sub");
    NodeFS.mkdirSync(cwd);

    const repos = await describeRepositories(cwd);
    expect(repos.map((repo) => repo.root)).toEqual([inner, outer]);
    const [innerRepo, outerRepo] = repos;
    expect(innerRepo).toMatchObject({
      relativeCwd: "sub",
      remotes: [],
      branch: null,
      head: git(inner, "rev-parse", "HEAD"),
      dirtyFiles: 2,
      unpushedCommits: null,
    });
    expect(outerRepo).toMatchObject({
      relativeCwd: "inner/sub",
      branch: "main",
      head: git(outer, "rev-parse", "HEAD"),
      // The nested repository shows as one untracked entry.
      dirtyFiles: 1,
      unpushedCommits: 1,
    });
    expect(outerRepo!.remotes).toEqual([
      { name: "mirror", url: "https://example.invalid/outer.git" },
      { name: "origin", url: "git@example.invalid:team/outer.git" },
      { name: "up", url: upstream },
    ]);
  });

  it("is empty outside any repository and for a cwd that no longer exists", async () => {
    const dir = tmp();
    expect(await describeRepositories(dir)).toEqual([]);
    expect(await describeRepositories(NodePath.join(dir, "gone"))).toEqual([]);
    expect(await describeRepositories(null)).toEqual([]);
  });

  it("drops credentials from remote URLs only", () => {
    expect(redactRemoteUrl("https://x-token:abc@host/r.git")).toBe("https://host/r.git");
    expect(redactRemoteUrl("git@host:r.git")).toBe("git@host:r.git");
    expect(redactRemoteUrl("ssh://git@host/r.git")).toBe("ssh://git@host/r.git");
  });
});

describe("snapshotTranscript", () => {
  it("copies up to the size seen at start, cut at the last complete line", async () => {
    const dir = tmp();
    const source = NodePath.join(dir, "s.jsonl");
    NodeFS.writeFileSync(source, '{"a":1}\n{"b":2}\n{"c":');
    const target = NodePath.join(dir, "t.jsonl.gz");
    const bytes = await snapshotTranscript(source, target, {
      afterSized: () => NodeFS.appendFileSync(source, '3}\n{"d":4}\n'),
    });
    expect(bytes).toBe(16);
    expect(NodeZlib.gunzipSync(NodeFS.readFileSync(target)).toString()).toBe('{"a":1}\n{"b":2}\n');
  });

  it("refuses a transcript without one complete line", async () => {
    const dir = tmp();
    const source = NodePath.join(dir, "s.jsonl");
    NodeFS.writeFileSync(source, '{"a":');
    await expect(snapshotTranscript(source, NodePath.join(dir, "t.gz"))).rejects.toMatchObject({
      code: "transcript_empty",
    });
  });
});

/** A fake `ssh` first on PATH: records its arguments, runs the remote command in a fake home. */
function fakeSsh(options: { readonly fail?: boolean } = {}) {
  const bin = tmp("tkcode-bin-");
  const remoteHome = tmp("tkcode-remote-");
  const argsFile = NodePath.join(bin, "args.txt");
  const script = options.fail
    ? '#!/bin/sh\ncat >/dev/null\necho "Permission denied (publickey)." >&2\nexit 255\n'
    : [
        "#!/bin/sh",
        `printf '%s\\n' "$@" > '${argsFile}'`,
        'for a in "$@"; do last="$a"; done',
        `cd '${remoteHome}' && exec sh -c "$last"`,
        "",
      ].join("\n");
  NodeFS.writeFileSync(NodePath.join(bin, "ssh"), script, { mode: 0o755 });
  return {
    remoteHome,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    args: () => NodeFS.readFileSync(argsFile, "utf8").trimEnd().split("\n"),
  };
}

describe("uploadBundle", () => {
  it("runs the contract command and leaves only the finished folder", async () => {
    const staging = tmp();
    for (const name of ["manifest.json", "transcript.jsonl.gz", "sidecar.tar.gz"]) {
      NodeFS.writeFileSync(NodePath.join(staging, name), name);
    }
    const ssh = fakeSsh();
    const id = "fedcba9876543210fedcba9876543210";
    await uploadBundle({
      config,
      importId: id,
      stagingDir: staging,
      timeoutMs: 30_000,
      env: ssh.env,
    });
    expect(ssh.args()).toEqual([
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "tk-team",
      remoteUploadCommand(config, id),
    ]);
    const inbox = NodePath.join(ssh.remoteHome, config.inbox);
    expect(NodeFS.readdirSync(inbox)).toEqual([id]);
    expect(NodeFS.readdirSync(NodePath.join(inbox, id)).toSorted()).toEqual([
      "manifest.json",
      "sidecar.tar.gz",
      "transcript.jsonl.gz",
    ]);
    expect(NodeFS.readFileSync(NodePath.join(inbox, id, "manifest.json"), "utf8")).toBe(
      "manifest.json",
    );
  });
});

const SESSION_ID = "11111111-2222-3333-4444-555555555555";

function fakeQuery(overrides: {
  driver?: string;
  nativeId?: string | null;
  running?: boolean;
  cwd?: string;
}) {
  const query: SqlRunner = async (sql) => {
    if (sql.includes("FROM orchestration_v2_projection_threads")) {
      return [
        {
          title: "Uma conversa",
          payload_json: JSON.stringify({ modelSelection: { model: "claude-opus-5-5" } }),
          deleted_at: null,
          active_provider_thread_id: "pt-1",
        },
      ];
    }
    if (sql.includes("FROM orchestration_v2_projection_provider_threads")) {
      return [
        {
          provider_thread_id: "pt-1",
          provider_session_id: "ps-1",
          driver: overrides.driver ?? "claudeAgent",
          payload_json: JSON.stringify({
            nativeThreadRef:
              overrides.nativeId === null
                ? null
                : { driver: "claudeAgent", nativeId: overrides.nativeId ?? SESSION_ID },
          }),
        },
      ];
    }
    if (sql.includes("FROM orchestration_v2_projection_provider_sessions")) {
      return [{ model: null, payload_json: JSON.stringify({ cwd: overrides.cwd ?? "/nowhere" }) }];
    }
    if (sql.includes("FROM orchestration_v2_projection_runs")) {
      return overrides.running ? [{ run_id: "r" }] : [];
    }
    return [];
  };
  return query;
}

describe("readPassThread", () => {
  it("reads title, model, session, cwd and a running turn", async () => {
    expect(await readPassThread(fakeQuery({ running: true }), "t-1")).toEqual({
      threadId: "t-1",
      title: "Uma conversa",
      model: "claude-opus-5-5",
      sessionId: SESSION_ID,
      cwd: "/nowhere",
      turnRunning: true,
    });
  });

  it("refuses a thread that is not Claude, or has no session yet", async () => {
    await expect(readPassThread(fakeQuery({ driver: "codex" }), "t")).rejects.toMatchObject({
      code: "not_claude",
      message: "Só as conversas com o Claude podem passar para o TK Code.",
    });
    await expect(readPassThread(fakeQuery({ nativeId: null }), "t")).rejects.toMatchObject({
      code: "no_session",
    });
    const none: SqlRunner = async () => [];
    await expect(readPassThread(none, "t")).rejects.toBeInstanceOf(TkCodePassError);
  });
});

describe("passThreadToTkCode", () => {
  let tmpRoot: string;
  let previousTmp: string | undefined;
  beforeEach(() => {
    previousTmp = process.env.TMPDIR;
    tmpRoot = tmp("tkcode-staging-");
    process.env.TMPDIR = tmpRoot;
  });
  afterEach(() => {
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
  });

  const setup = () => {
    const home = NodeFS.mkdtempSync(NodePath.join(tmpRoot, "home-"));
    const stateDir = NodeFS.mkdtempSync(NodePath.join(tmpRoot, "state-"));
    NodeFS.writeFileSync(NodePath.join(stateDir, TKCODE_CONFIG_FILE), JSON.stringify(config));
    const cwd = "/Users/someone/project";
    const folder = NodePath.join(home, ".claude", "projects", "-Users-someone-project");
    NodeFS.mkdirSync(NodePath.join(folder, SESSION_ID, "subagents"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(folder, `${SESSION_ID}.jsonl`), `{"cwd":"${cwd}"}\n`);
    NodeFS.writeFileSync(NodePath.join(folder, SESSION_ID, "subagents", "a.jsonl"), "{}\n");
    return { home, stateDir, cwd };
  };
  const stagingLeft = () =>
    NodeFS.readdirSync(tmpRoot).filter((name) => name.startsWith("t3-tkcode-"));

  it("uploads the bundle, returns the claim URL and removes the staging folder", async () => {
    const { home, stateDir, cwd } = setup();
    const ssh = fakeSsh();
    const result = await passThreadToTkCode({
      stateDir,
      threadId: "t-1",
      query: fakeQuery({ cwd }),
      appVersion: "9.9.9",
      env: { ...ssh.env, CLAUDE_CONFIG_DIR: "" },
      homeDir: home,
    });
    expect(result.url).toBe(`https://tk.example/import/${result.importId}`);
    expect(result.importId).toMatch(/^[a-f0-9]{32}$/);
    expect(result.turnRunning).toBe(false);
    const folder = NodePath.join(ssh.remoteHome, config.inbox, result.importId);
    expect(NodeFS.readdirSync(NodePath.dirname(folder))).toEqual([result.importId]);
    const manifest = JSON.parse(
      NodeFS.readFileSync(NodePath.join(folder, "manifest.json"), "utf8"),
    );
    expect(manifest).toMatchObject({
      version: 1,
      source: { app: "t3code", appVersion: "9.9.9", threadId: "t-1" },
      title: "Uma conversa",
      provider: { driver: "claudeAgent", sessionId: SESSION_ID, model: "claude-opus-5-5" },
      cwd,
      repositories: [],
      turnRunning: false,
      transcript: { bytes: `{"cwd":"${cwd}"}\n`.length },
    });
    const listing = NodeChildProcess.execFileSync(
      "tar",
      ["-tzf", NodePath.join(folder, "sidecar.tar.gz")],
      { encoding: "utf8" },
    );
    expect(listing).toContain("subagents/a.jsonl");
    expect(stagingLeft()).toEqual([]);
  });

  it("reports a failing ssh with its last line and removes the staging folder", async () => {
    const { home, stateDir, cwd } = setup();
    const ssh = fakeSsh({ fail: true });
    await expect(
      passThreadToTkCode({
        stateDir,
        threadId: "t-1",
        query: fakeQuery({ cwd }),
        appVersion: "9.9.9",
        env: { ...ssh.env, CLAUDE_CONFIG_DIR: "" },
        homeDir: home,
      }),
    ).rejects.toMatchObject({
      code: "upload_failed",
      message: "Não consegui enviar a conversa para o TK Code: Permission denied (publickey).",
    });
    expect(stagingLeft()).toEqual([]);
  });

  it("refuses when not configured", async () => {
    const { home, stateDir } = setup();
    NodeFS.rmSync(NodePath.join(stateDir, TKCODE_CONFIG_FILE));
    await expect(
      passThreadToTkCode({
        stateDir,
        threadId: "t-1",
        query: fakeQuery({}),
        appVersion: "x",
        homeDir: home,
      }),
    ).rejects.toMatchObject({ code: "not_configured" });
  });
});
