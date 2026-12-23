import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { agents, applyPendingMigrations, closeRegisteredClients, companies, createDb, environmentLeases, heartbeatRunEvents, heartbeatRuns, type Db } from "@paperclipai/db";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../../../__tests__/helpers/external-test-database.js";
import { createAgentLifecycle, configureAgentLifecycle } from "../../../services/agent-lifecycle.js";
import { createLifecycleDriver } from "../../../services/agent-lifecycle-driver.js";
import { agentExecutionStopBlocker } from "../../../services/agent-execution-stop.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_AGENT_LIFECYCLE_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

// Shapes of the runs that held three agents in `pausing` on 2026-12-22.
const unknownCancellation = { source: "unknown", expected: false, initiator: { type: "system" },
  reason: "Execution stopped without a recorded cancellation request", recordedAt: "2000-01-01T00:00:01Z" };
const stuckRuns = [
  { errorCode: "legacy_disposition_repair_suppressed", resultJson: { cancellation: unknownCancellation } },
  { errorCode: "agent_not_invokable", resultJson: { cancellation: unknownCancellation } },
  { errorCode: "issue_reassigned", resultJson: { executionCancellation: { state: "requested" },
    executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } },
  { errorCode: "agent_paused", resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } },
];

(support.supported ? describe : describe.skip)("stop proof for cancelled runs that never reached a provider", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  beforeAll(async () => {
    if (external) { await applyPendingMigrations(external); db = createDb(external); }
    else { database = await startEmbeddedPostgresTestDatabase("paperclip-never-dispatched-"); db = createDb(database.connectionString); }
  }, 90_000);
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => { if (external) await closeRegisteredClients(external); else await database?.cleanup(); });

  async function fixture(patch: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
    const id = randomUUID();
    const [company] = await db.insert(companies).values({ name: "Never dispatched", issuePrefix: `N${id.slice(0, 7)}` }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Long history",
      adapterType: "codex_local", status: "idle", lifecycleState: "ready" }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id,
      status: "cancelled", invocationSource: "automation", runtimeMode: "legacy", executionStage: "settled",
      startedAt: new Date("2000-01-01T00:00:00Z"), finishedAt: new Date("2000-01-01T00:00:01Z"),
      controllerBootId: randomUUID(), controllerLeaseExpiresAt: null,
      runnerProfileJson: { adapterDispatch: { adapterType: "codex_local" } }, ...stuckRuns[0], ...patch }).returning();
    return { agent, run };
  }

  it.each(stuckRuns)("finishes a pause after $errorCode", async stuckRun => {
    const { agent } = await fixture(stuckRun);
    const work = configureAgentLifecycle(db, { requiredPluginIds: async () => [], runPlugin: async () => "complete",
      runHost: createLifecycleDriver(db, {} as never).runHost });
    try {
      await createAgentLifecycle(db).pauseAgent(agent.id);
      await work.process(agent.id);
      const [paused] = await db.select().from(agents).where(eq(agents.id, agent.id));
      expect(paused).toMatchObject({ status: "paused", lifecycleState: "paused", lifecycleHolds: ["manual"] });
    } finally { await work.stop(); }
  });

  it.each([
    { usageJson: { budgetDispatch: { handedOffAt: "2000-01-01T00:00:00Z" } } },
    { executionStage: "dispatching" }, { executionStage: "preparing" }, { finishedAt: null }, { controllerBootId: null },
    { processStartedAt: new Date("2000-01-01T00:00:00Z") }, { sessionIdAfter: "provider-session" },
    { resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: true } } },
    { resultJson: { workspaceRestoreFailure: "restore_lock_timeout" } },
    { runnerProfileJson: { adapterDispatch: { adapterType: "codex_local" }, remoteWorkspace: {} } },
  ])("keeps waiting when the evidence is contradictory: %j", async patch => {
    const { agent } = await fixture(patch);
    expect(await agentExecutionStopBlocker(db, [agent.id])).toBe("legacy_stop_unproven");
  });

  it("keeps waiting after a recorded adapter start", async () => {
    const { agent, run } = await fixture();
    await db.insert(heartbeatRunEvents).values({ companyId: run.companyId, agentId: agent.id, runId: run.id, seq: 1,
      eventType: "adapter.invoke", payload: { adapterType: "codex_local" } });
    expect(await agentExecutionStopBlocker(db, [agent.id])).toBe("legacy_stop_unproven");
  });

  it("keeps waiting while lease cleanup is in flight", async () => {
    const { agent, run } = await fixture();
    await db.insert(environmentLeases).values({ companyId: run.companyId, heartbeatRunId: run.id, provider: "local",
      status: "released", cleanupStatus: "success", releasedAt: new Date(0), metadata: { pendingCleanupInFlight: true } });
    expect(await agentExecutionStopBlocker(db, [agent.id])).toBe("legacy_stop_unproven");
  });

  it("reads no saved output or context for finished runs", async () => {
    const { agent } = await fixture({ status: "succeeded", errorCode: null });
    const select = vi.spyOn(db, "select");
    expect(await agentExecutionStopBlocker(db, [agent.id])).toBeNull();
    const historyColumns = Object.keys(select.mock.calls[0]?.[0] ?? {});
    expect(historyColumns).toContain("status");
    for (const heavy of ["resultJson", "contextSnapshot", "stdoutExcerpt", "stderrExcerpt", "usageJson"]) {
      expect(historyColumns).not.toContain(heavy);
    }
  });
});
