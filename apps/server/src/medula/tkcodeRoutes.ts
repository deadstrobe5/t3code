/**
 * HTTP routes for passing a chat to TK Code (see tkcodePass.ts):
 * `GET /api/medula/tkcode` says whether it is configured, and
 * `POST /api/medula/tkcode/pass` with `{threadId}` passes one thread.
 */
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import { authenticateRawRouteWithScope } from "../http.ts";
import * as TkCodePass from "./tkcodePass.ts";

const noStore = { "cache-control": "no-store" };

const json = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: noStore });

const authErrors = {
  EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
  EnvironmentInternalError: HttpServerRespondable.toResponse,
  EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
} as const;

export const statusRoute = HttpRouter.add(
  "GET",
  TkCodePass.MEDULA_TKCODE_PATH,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
    const config = yield* ServerConfig.ServerConfig;
    const tkcode = yield* Effect.promise(() => TkCodePass.readTkCodeConfig(config.stateDir));
    return json({ configured: tkcode !== null });
  }).pipe(Effect.catchTags(authErrors), Effect.withTracerEnabled(false)),
);

/** Passes are long (an upload of up to hundreds of MB): one per thread at a time. */
const passing = new Set<string>();

export const passRoute = HttpRouter.add(
  "POST",
  TkCodePass.MEDULA_TKCODE_PASS_PATH,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* request.json.pipe(Effect.orElseSucceed(() => null));
    const threadId =
      typeof body === "object" && body !== null && "threadId" in body
        ? (body as { threadId: unknown }).threadId
        : undefined;
    if (typeof threadId !== "string" || threadId.trim().length === 0) {
      return json({ error: "Falta indicar a conversa." }, 400);
    }
    if (passing.has(threadId)) {
      return json({ error: "Esta conversa já está a passar para o TK Code." }, 409);
    }
    const config = yield* ServerConfig.ServerConfig;
    const sql = yield* SqlClient.SqlClient;
    const context = yield* Effect.context<never>();
    const query: TkCodePass.SqlRunner = (text, params) =>
      Effect.runPromiseWith(context)(sql.unsafe<Record<string, unknown>>(text, params));
    const log: TkCodePass.PassLog = (event, fields) => {
      Effect.runForkWith(context)(Effect.logInfo(event, fields));
    };
    passing.add(threadId);
    const outcome = yield* Effect.promise(() =>
      TkCodePass.passThreadToTkCode({
        stateDir: config.stateDir,
        threadId,
        query,
        appVersion: packageJson.version,
        log,
      }).then(
        (result) => ({ ok: true as const, result }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
    ).pipe(Effect.ensuring(Effect.sync(() => passing.delete(threadId))));
    if (outcome.ok) return json(outcome.result);
    if (outcome.error instanceof TkCodePass.TkCodePassError) {
      return json(
        { error: outcome.error.message, code: outcome.error.code },
        TkCodePass.statusForPassError(outcome.error.code),
      );
    }
    yield* Effect.logWarning("medula.tkcode.pass.defect", { error: String(outcome.error) });
    return json({ error: "Não consegui passar a conversa para o TK Code." }, 500);
  }).pipe(Effect.catchTags(authErrors), Effect.withTracerEnabled(false)),
);

export const layer = Layer.mergeAll(statusRoute, passRoute);
