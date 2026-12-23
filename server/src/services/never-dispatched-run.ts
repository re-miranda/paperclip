import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRunEvents, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { executionStartedEventPredicate } from "./pre-dispatch-execution-evidence.js";

/** Lease states that can still hold a resource, or that lack proof of cleanup. */
function unprovenLeaseCondition() {
  return sql`(coalesce(${environmentLeases.provider}, 'local') <> 'local' or ${environmentLeases.releasedAt} is null
    or ${environmentLeases.status} = 'pending_cleanup' or ${environmentLeases.cleanupStatus} = 'failed'
    or coalesce(${environmentLeases.metadata}->'pendingCleanupInFlight', 'false'::jsonb) = 'true'::jsonb)`;
}

/**
 * A cancelled legacy run whose executor finished without calling its adapter.
 *
 * Such a run has no process to acknowledge a Stop, so a pause waited for it for ever
 * (outage of 2026-12-22; upstream #22296, #24192). Two durable records prove the stop:
 * - `budgetDispatch.handedOffAt` is written under the run lock before the adapter is
 *   called, and only while the run is `running`. A cancelled run cannot gain it later.
 * - `executionStage = 'settled'` is written after the owning executor unwound.
 * The other clauses reject rows with contradictory evidence.
 */
function neverDispatchedLegacyRunCondition() {
  return and(
    eq(heartbeatRuns.runtimeMode, "legacy"), eq(heartbeatRuns.status, "cancelled"),
    eq(heartbeatRuns.executionStage, "settled"),
    isNotNull(heartbeatRuns.finishedAt), isNotNull(heartbeatRuns.controllerBootId),
    isNull(heartbeatRuns.controllerLeaseExpiresAt),
    isNull(heartbeatRuns.processPid), isNull(heartbeatRuns.processGroupId), isNull(heartbeatRuns.processStartedAt),
    isNull(heartbeatRuns.nativeIssueId), isNull(heartbeatRuns.nativeSessionId), isNull(heartbeatRuns.sessionIdAfter),
    sql`${heartbeatRuns.usageJson}#>'{budgetDispatch,handedOffAt}' is null`,
    sql`coalesce(${heartbeatRuns.resultJson}#>'{executionRecovery,providerWorkStarted}', 'false'::jsonb) = 'false'::jsonb`,
    sql`${heartbeatRuns.resultJson}->'workspaceRestoreFailure' is null`,
    sql`${heartbeatRuns.resultJson}->'workspaceRestoreRecovery' is null`,
    sql`not (coalesce(${heartbeatRuns.runnerProfileJson}, '{}'::jsonb) ?| array[
      'nativeExecutionInput', 'nativeWorkspaceSync', 'remoteWorkspace', 'nativeWorkspaceFinalizationOwner', 'sessionCheckpoint'])`,
    sql`not exists (select 1 from ${nativeRunFinalizations}
      where ${nativeRunFinalizations.companyId} = ${heartbeatRuns.companyId} and ${nativeRunFinalizations.runId} = ${heartbeatRuns.id})`,
    sql`not exists (select 1 from ${environmentLeases}
      where ${environmentLeases.companyId} = ${heartbeatRuns.companyId} and ${environmentLeases.heartbeatRunId} = ${heartbeatRuns.id}
        and ${unprovenLeaseCondition()})`,
    sql`not exists (select 1 from ${heartbeatRunEvents}
      where ${and(eq(heartbeatRunEvents.companyId, heartbeatRuns.companyId),
        eq(heartbeatRunEvents.runId, heartbeatRuns.id), executionStartedEventPredicate())})`,
  );
}

/**
 * True when saved records prove that a cancelled run never reached its provider.
 *
 * @example
 * if (await isNeverDispatchedLegacyRun(db, run)) return null; // nothing is left to stop
 */
export async function isNeverDispatchedLegacyRun(
  db: Db, run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId">,
): Promise<boolean> {
  const [proven] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId), neverDispatchedLegacyRunCondition()))
    .limit(1);
  return Boolean(proven);
}
