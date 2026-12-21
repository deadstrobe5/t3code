// oxlint-disable effecttsgo/node-builtin-import -- the test writes the config file directly.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpBody, HttpClient, HttpClientRequest, HttpRouter } from "effect/http";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { TKCODE_CONFIG_FILE } from "./tkcodePass.ts";
import * as MedulaTkCode from "./tkcodeRoutes.ts";

const layerDeps = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "medula-tkcode-routes-" }).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);

it.layer(layerDeps)("medula tkcode routes", (it) => {
  it.effect("says not configured, refuses to pass, and refuses a thread that is not Claude", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const config = yield* ServerConfig.ServerConfig;
      const sql = yield* SqlClient.SqlClient;
      const session = yield* auth.issueSession({
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      });
      const services = yield* Layer.build(
        HttpRouter.serve(MedulaTkCode.layer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerConfig.layer(config),
              Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth),
              Layer.succeed(SqlClient.SqlClient, sql),
            ),
          ),
          Layer.provideMerge(NodeHttpServer.layerTest),
        ),
      );
      const client = Context.get(services, HttpClient.HttpClient);
      const headers = { authorization: `Bearer ${session.token}` };
      const status = () =>
        client
          .execute(HttpClientRequest.get("/api/medula/tkcode", { headers }))
          .pipe(Effect.flatMap((response) => response.json));
      const pass = (threadId: string) =>
        client
          .execute(
            HttpClientRequest.post("/api/medula/tkcode/pass", {
              headers,
              body: HttpBody.text(JSON.stringify({ threadId }), "application/json"),
            }),
          )
          .pipe(
            Effect.flatMap((response) =>
              Effect.map(response.json, (body) => ({ status: response.status, body })),
            ),
          );

      expect(yield* status()).toEqual({ configured: false });
      const refused = yield* pass("thread-1");
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({
        code: "not_configured",
        error: "A passagem para o TK Code não está configurada neste computador.",
      });

      NodeFS.writeFileSync(
        NodePath.join(config.stateDir, TKCODE_CONFIG_FILE),
        JSON.stringify({ sshHost: "tk", inbox: "inbox", url: "https://tk.example" }),
      );
      expect(yield* status()).toEqual({ configured: true });

      yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
         active_provider_thread_id, created_at, updated_at, payload_json)
        VALUES ('thread-1', 'p', 'Codex', 'codex', 'full-access', 'default', 'pt-1',
         '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
        (provider_thread_id, thread_id, provider, provider_session_id, status,
         first_run_ordinal, last_run_ordinal, updated_at, payload_json, driver, provider_instance_id)
        VALUES ('pt-1', 'thread-1', 'codex', 'ps-1', 'idle', 1, 1,
         '2026-01-01T00:00:00.000Z', '{"nativeThreadRef":{"driver":"codex","nativeId":"abc"}}',
         'codex', 'codex')`;
      const notClaude = yield* pass("thread-1");
      expect(notClaude.status).toBe(409);
      expect(notClaude.body).toMatchObject({
        code: "not_claude",
        error: "Só as conversas com o Claude podem passar para o TK Code.",
      });

      const missing = yield* pass("thread-missing");
      expect(missing.status).toBe(404);
      expect(missing.body).toMatchObject({ code: "thread_not_found" });
    }),
  );
});
