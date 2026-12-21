#!/usr/bin/env node
// Pass one T3 chat to TK Code without the app, with the header button's code, against the
// state database opened read-only. --dry-run builds and prints the bundle, uploads nothing.
//   node scripts/medula/passar-tkcode.mjs <threadId> [--base-dir <dir, ~/.t3>] [--dry-run] [--keep]
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

const here = NodePath.dirname(new URL(import.meta.url).pathname);
const Pass = await import(NodePath.join(here, "../../apps/server/src/medula/tkcodePass.ts"));

const usage = () => {
  console.error(
    "uso: passar-tkcode.mjs <threadId> [--base-dir <pasta, por omissão ~/.t3>] [--dry-run] [--keep]",
  );
  process.exit(2);
};

const args = process.argv.slice(2);
let threadId = null;
let baseDir = NodePath.join(NodeOS.homedir(), ".t3");
let dryRun = false;
let keep = false;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--dry-run") dryRun = true;
  else if (arg === "--keep") keep = true;
  else if (arg === "--base-dir") {
    const value = args[++i];
    if (!value) usage();
    baseDir = NodePath.resolve(value.replace(/^~(?=$|\/)/, NodeOS.homedir()));
  } else if (arg.startsWith("-") || threadId !== null) usage();
  else threadId = arg;
}
if (threadId === null) usage();

const stateDir = NodePath.join(baseDir, "userdata");
const db = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "statev2.sqlite"), {
  readOnly: true,
});
const query = async (sql, params) => db.prepare(sql).all(...params);

const readAppVersion = async () => {
  try {
    const runtime = JSON.parse(
      await NodeFSP.readFile(NodePath.join(stateDir, "server-runtime.json"), "utf8"),
    );
    if (typeof runtime.serverVersion === "string" && runtime.serverVersion)
      return runtime.serverVersion;
  } catch {}
  const pkg = JSON.parse(
    await NodeFSP.readFile(NodePath.join(here, "../../apps/server/package.json"), "utf8"),
  );
  return pkg.version;
};

const log = (event, fields) => console.error(`${event} ${JSON.stringify(fields)}`);
const options = { stateDir, threadId, query, appVersion: await readAppVersion(), log };

try {
  if (dryRun) {
    const { transcript, bundle } = await Pass.prepareTkCodePass(options);
    try {
      console.log(JSON.stringify(bundle.manifest, null, 2));
      console.log(`transcrição: ${transcript.file}`);
      console.log(`auxiliares: ${transcript.sidecarDir ?? "(nenhuma pasta)"}`);
      for (const file of bundle.files) console.log(`${file.name}: ${file.bytes} bytes`);
      console.log(`total a enviar: ${bundle.bytes} bytes`);
      const config = await Pass.readTkCodeConfig(stateDir);
      console.log(
        config === null
          ? `configuração: em falta ou inválida (${NodePath.join(stateDir, Pass.TKCODE_CONFIG_FILE)})`
          : `configuração: ok (comando remoto: ${Pass.remoteUploadCommand(config, "0".repeat(32))})`,
      );
      if (keep) console.log(`pasta de preparação: ${bundle.dir}`);
    } finally {
      if (!keep) await NodeFSP.rm(bundle.dir, { recursive: true, force: true });
    }
  } else {
    const result = await Pass.passThreadToTkCode(options);
    console.log(JSON.stringify(result, null, 2));
    console.log(result.url);
  }
} catch (error) {
  console.error(
    error instanceof Pass.TkCodePassError ? error.message : String(error?.stack ?? error),
  );
  process.exitCode = 1;
} finally {
  db.close();
}
