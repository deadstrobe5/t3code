import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as MedulaAutoResume from "../medula/autoResume.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const quotaReturnReaders = new Map<string, (nowMs: number) => Promise<number | null>>();
const readQuotaReturn = (command: string) => {
  let reader = quotaReturnReaders.get(command);
  if (reader === undefined) {
    reader = MedulaAutoResume.makeQuotaReturnReader(command);
    quotaReturnReaders.set(command, reader);
  }
  return reader;
};

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const medula = MedulaAutoResume.readMedulaResumeConfig(process.env);
    // Medula: a quota return can come before the reset and the pacer spaces
    // resumes, so the reset-based idle hint would sleep through both.
    if (!medula.enabled && (yield* due.isIdle(nowMs))) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const autoResume = preferences.autoResumeLimitedThreads || medula.enabled;
    const pacer = medula.enabled ? MedulaAutoResume.sharedResumePacer(medula.intervalMs) : null;
    const quotaReturnMs =
      medula.enabled && medula.command !== null
        ? yield* Effect.promise(() => readQuotaReturn(medula.command!)(nowMs))
        : null;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      // Medula lists every armed thread (for the "resumes at" banner, and a
      // quota return may come before the reset) and lets the due time decide.
      now: medula.enabled ? DateTime.add(now, { days: 365 }) : now,
      autoResume,
      snooze: preferences.snoozeLimitedThreads,
    });
    let acted = false;
    const dueMs = (thread: ProjectionStore.ProjectionLimitRecoveryCandidate) =>
      MedulaAutoResume.resumeDueMs(Date.parse(thread.usageLimitResetAt ?? ""), quotaReturnMs);
    pacer?.setWaiting(
      candidates
        .map((thread) => ({ threadId: thread.id, dueMs: dueMs(thread) }))
        .filter((entry) => Number.isFinite(entry.dueMs)),
    );
    for (const thread of candidates) {
      const command = limitRecoveryCommand(
        thread,
        autoResume,
        nowMs,
        preferences.snoozeLimitedThreads,
        medula.enabled ? { dueMs: dueMs(thread), text: medula.text } : undefined,
      );
      if (command === null) continue;
      if (command.type === "message.dispatch" && pacer !== null) {
        if (!pacer.canDispatch(thread.id, nowMs)) continue;
        pacer.recordDispatch(thread.id, nowMs);
      }
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted || medula.enabled) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(readVersion, wakeAt ?? Infinity, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
