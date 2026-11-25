import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { activityRoutes } from "../routes/activity.js";
import { issueRoutes } from "../routes/issues.js";
import { buildExecutionContinuation } from "../services/execution-continuation.js";
import { heartbeatService } from "../services/heartbeat.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { commentIdsHiddenFromAgentReader } from "../services/queued-comment-agent-visibility.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping queued-comment visibility tests: ${support.reason ?? "unsupported environment"}`);

const QUEUED_REFUSAL = "A newer message is queued for your next run. Finish this run without asking a question; the message will be delivered next.";

// MIR-1976 (replay of the MIR-1961 probe): a comment parked for a busy legacy
// run must stay out of that agent's comment reads until its next run gets it.
describePostgres("queued comments are hidden from the agent they are queued for", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-queued-visibility-");
    db = createDb(tempDb.connectionString);
  }, 30_000);
  afterEach(async () => { await db.execute(sql`TRUNCATE TABLE companies CASCADE`); });
  afterAll(async () => { await db?.$client.end(); await tempDb?.cleanup(); });

  type Reader = { agentId: string; runId: string } | "board";

  function app(companyId: string, reader: Reader) {
    const testApp = express();
    testApp.use(express.json());
    testApp.use((req, _res, next) => {
      (req as any).actor = {
        type: reader === "board" ? "board" : "agent",
        ...(reader === "board" ? {} : { ...reader, companyId }),
        source: "session",
        userId: "queue-owner",
        companyIds: [companyId],
        memberships: [{ companyId, status: "active", membershipRole: "operator" }],
        isInstanceAdmin: false,
      };
      next();
    });
    testApp.use("/api", issueRoutes(db, {} as any, {}));
    testApp.use("/api", activityRoutes(db));
    testApp.use(errorHandler);
    return testApp;
  }

  async function seed(options: { adapterType: string; queued: number; runtimeMode?: "legacy" | "native" }) {
    const [companyId, agentId, otherAgentId, issueId, runId, otherRunId, wakeId, deliveredId] =
      Array.from({ length: 8 }, () => randomUUID());
    const queuedIds = Array.from({ length: options.queued }, () => randomUUID());
    await db.insert(companies).values({ id: companyId, name: "Visibility Co", issuePrefix: "VIS", requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values([agentId, otherAgentId].map((id, index) => ({
      id, companyId, name: index === 0 ? "Busy agent" : "Other agent", role: "engineer", status: "idle",
      // One run at a time, so a promoted follow-up run stays queued and no provider is launched.
      adapterType: options.adapterType, adapterConfig: {}, runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } }, permissions: {},
    })));
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "queue-owner", status: "active", membershipRole: "operator" });
    await db.insert(heartbeatRuns).values([
      { id: runId, companyId, agentId, invocationSource: "assignment", status: "running", runtimeMode: options.runtimeMode ?? "legacy",
        createdAt: new Date("2026-11-20T10:00:00.000Z"), startedAt: new Date("2026-11-20T10:00:01.000Z"),
        contextSnapshot: { issueId, wakeCommentIds: [deliveredId], paperclipWake: { comments: [{ id: deliveredId }] } } },
      { id: otherRunId, companyId, agentId: otherAgentId, invocationSource: "assignment", status: "running", runtimeMode: "legacy",
        startedAt: new Date("2026-11-20T10:00:01.000Z"), contextSnapshot: { issueId: randomUUID() } },
    ]);
    await db.insert(issues).values({ id: issueId, companyId, identifier: "VIS-1", title: "Queued while busy", status: "in_progress",
      priority: "medium", assigneeAgentId: agentId, executionRunId: runId });
    const at = (minute: number) => new Date(`2026-11-20T10:0${minute}:00.000Z`);
    await db.insert(issueComments).values([
      { id: deliveredId, companyId, issueId, authorType: "user" as const, authorUserId: "queue-owner", body: "Delivered at run start",
        createdAt: new Date("2026-11-20T09:59:00.000Z"), updatedAt: new Date("2026-11-20T09:59:00.000Z") },
      ...queuedIds.map((id, index) => ({ id, companyId, issueId, authorType: "user" as const, authorUserId: "queue-owner",
        body: `Queued message ${index + 1}`, createdAt: at(index + 1), updatedAt: at(index + 1) })),
    ]);
    const latest = queuedIds.at(-1);
    await db.insert(agentWakeupRequests).values({ id: wakeId, companyId, agentId, source: "automation", reason: "issue_commented",
      status: "deferred_issue_execution", requestedByActorType: "user", requestedByActorId: "queue-owner",
      payload: { issueId, commentId: latest, mutation: "comment",
        _paperclipWakeContext: { issueId, wakeReason: "issue_commented", commentId: latest, wakeCommentId: latest, wakeCommentIds: queuedIds } } });
    await db.insert(activityLog).values(queuedIds.map(commentId => ({ companyId, actorType: "user", actorId: "queue-owner",
      action: "issue.comment_added", entityType: "issue", entityId: issueId, details: { commentId, bodySnippet: "Queued message" } })));
    return { companyId, agentId, otherAgentId, issueId, runId, otherRunId, wakeId, deliveredId, queuedIds };
  }

  async function readableCommentIds(f: Awaited<ReturnType<typeof seed>>, reader: Reader) {
    const client = request(app(f.companyId, reader));
    const [list, recent, context, queue, activity, singles] = await Promise.all([
      client.get(`/api/issues/${f.issueId}/comments?order=asc`).expect(200),
      client.get(`/api/issues/${f.issueId}/recent-comments`).expect(200),
      client.get(`/api/issues/${f.issueId}/heartbeat-context?wakeCommentId=${f.queuedIds.at(-1)}`).expect(200),
      client.get(`/api/issues/${f.issueId}/queued-comments`).expect(200),
      client.get(`/api/issues/${f.issueId}/activity`).expect(200),
      Promise.all(f.queuedIds.map(id => client.get(`/api/issues/${f.issueId}/comments/${id}`))),
    ]);
    return {
      list: list.body.map((comment: { id: string }) => comment.id) as string[],
      recent: recent.body.comments.map((comment: { id: string }) => comment.id) as string[],
      wakeComment: (context.body.wakeComment?.id ?? null) as string | null,
      cursor: context.body.commentCursor as { totalComments: number; latestCommentId: string | null },
      queue: queue.body.entries.map((entry: { comment: { id: string } }) => entry.comment.id) as string[],
      activity: activity.body.map((event: { details?: { commentId?: string } }) => event.details?.commentId) as string[],
      singleStatuses: singles.map(response => response.status),
    };
  }

  function expectHidden(seen: Awaited<ReturnType<typeof readableCommentIds>>, f: Awaited<ReturnType<typeof seed>>) {
    expect(seen.list).toEqual([f.deliveredId]);
    expect(seen.recent).toEqual([f.deliveredId]);
    expect(seen.wakeComment).toBeNull();
    expect(seen.cursor).toMatchObject({ totalComments: 1, latestCommentId: f.deliveredId });
    expect(seen.queue).toEqual([]);
    expect(seen.activity).toEqual([]);
    expect(seen.singleStatuses).toEqual(f.queuedIds.map(() => 404));
  }

  function expectVisible(seen: Awaited<ReturnType<typeof readableCommentIds>>, f: Awaited<ReturnType<typeof seed>>) {
    expect(seen.list).toEqual([f.deliveredId, ...f.queuedIds]);
    expect(seen.recent).toEqual(expect.arrayContaining(f.queuedIds));
    expect(seen.wakeComment).toBe(f.queuedIds.at(-1));
    expect(seen.cursor).toMatchObject({ totalComments: f.queuedIds.length + 1, latestCommentId: f.queuedIds.at(-1) });
    expect([...seen.activity].sort()).toEqual([...f.queuedIds].sort());
    expect(seen.singleStatuses).toEqual(f.queuedIds.map(() => 200));
  }

  /** The busy run ends normally; the agent stays at capacity so the follow-up run is queued, not launched. */
  async function finishRunAndPromote(f: Awaited<ReturnType<typeof seed>>) {
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.runId));
    await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, f.issueId));
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "running", contextSnapshot: { issueId: randomUUID() } });
    await heartbeatService(db).resumeQueuedRuns();
    await heartbeatService(db).resumeQueuedRuns();
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, f.wakeId));
    const followUps = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agentId)))
      .filter(run => run.id !== f.runId && run.contextSnapshot?.issueId === f.issueId);
    return { wake, followUps };
  }

  it.each([
    { adapterType: "claude_local", queued: 1 },
    { adapterType: "claude_local", queued: 2 },
    { adapterType: "codex_local", queued: 1 },
  ])("hides $queued queued comment(s) from the busy $adapterType run, then delivers them once", async (options) => {
    const f = await seed(options);
    const busy = { agentId: f.agentId, runId: f.runId };

    expectHidden(await readableCommentIds(f, busy), f);
    expectVisible(await readableCommentIds(f, "board"), f);
    expectVisible(await readableCommentIds(f, { agentId: f.otherAgentId, runId: f.otherRunId }), f);
    expect((await readableCommentIds(f, "board")).queue).toEqual(f.queuedIds);

    const refusal = await issueThreadInteractionService(db).create({ id: f.issueId, companyId: f.companyId }, {
      kind: "ask_user_questions", sourceRunId: f.runId, continuationPolicy: "wake_assignee",
      payload: { version: 1, questions: [{ id: "scope", prompt: "Which scope?", selectionMode: "single", options: [{ id: "a", label: "A" }] }] },
    }, busy).then(() => null, (error: { status?: number; message?: string; details?: unknown }) => error);
    expect(refusal).toMatchObject({ status: 409, message: QUEUED_REFUSAL });
    expect(refusal?.details).toEqual({ reason: "newer_comment_not_delivered" });
    for (const id of f.queuedIds) expect(JSON.stringify([refusal?.message, refusal?.details])).not.toContain(id);

    const { wake, followUps } = await finishRunAndPromote(f);
    expect(wake.status).not.toBe("deferred_issue_execution");
    expect(followUps).toHaveLength(1);
    expect(followUps[0]!.id).toBe(wake.runId);
    expect(followUps[0]!.status).toBe("queued");
    expect(followUps[0]!.contextSnapshot?.wakeCommentIds).toEqual(f.queuedIds);

    // Delivered: the follow-up run, and the earlier run too, can now read them.
    expectVisible(await readableCommentIds(f, { agentId: f.agentId, runId: followUps[0]!.id }), f);
    expectVisible(await readableCommentIds(f, busy), f);
  });

  // Review MIR-1994, finding 1: the company feed and the comment-inputs view carry the same snippet.
  it("keeps a parked comment out of every activity view", async () => {
    const f = await seed({ adapterType: "claude_local", queued: 1 });
    const views = [`/api/companies/${f.companyId}/activity?entityType=issue&entityId=${f.issueId}`,
      `/api/issues/${f.issueId}/activity?view=comment-inputs&commentIds=${f.queuedIds[0]}`];
    for (const view of views) {
      const busy = await request(app(f.companyId, { agentId: f.agentId, runId: f.runId })).get(view).expect(200);
      expect(JSON.stringify(busy.body), view).not.toContain(f.queuedIds[0]);
      const board = await request(app(f.companyId, "board")).get(view).expect(200);
      expect(JSON.stringify(board.body), view).toContain(f.queuedIds[0]);
    }
  });

  // Review MIR-1994, finding 2: a comment parked while a legacy run is being prepared.
  it("keeps a parked comment out of the starting history of a legacy run, not of a native one", async () => {
    const f = await seed({ adapterType: "claude_local", queued: 1 });
    const history = async (hiddenCommentIds: string[]) => (await buildExecutionContinuation({ db, companyId: f.companyId, issueId: f.issueId,
      agentId: f.agentId, runId: f.runId, context: { issueId: f.issueId, wakeCommentIds: [f.deliveredId] }, summary: null,
      exposeLowTrustRaw: false, hiddenCommentIds })).messages.map(message => message.id);
    const hidden = await commentIdsHiddenFromAgentReader(db, { companyId: f.companyId, issueId: f.issueId, reader: { type: "agent", agentId: f.agentId, runId: f.runId } });
    expect(await history(hidden)).toEqual([f.deliveredId]);
    expect(await history([])).toEqual([f.deliveredId, ...f.queuedIds]);
    // A comment this wake itself carries is never dropped, even if still listed as parked.
    expect(await history([f.deliveredId, ...f.queuedIds])).toEqual([f.deliveredId]);
  });

  it("leaves the native Runner path alone", async () => {
    const f = await seed({ adapterType: "paperclip_runner", queued: 1, runtimeMode: "native" });
    expectVisible(await readableCommentIds(f, { agentId: f.agentId, runId: f.runId }), f);
  });

  it("never hides the agent's own comment or a comment its own wake delivered", async () => {
    const f = await seed({ adapterType: "claude_local", queued: 2 });
    const [own, received] = f.queuedIds as [string, string];
    const scope = { companyId: f.companyId, issueId: f.issueId };
    const hidden = (runId: string) => commentIdsHiddenFromAgentReader(db, { ...scope, reader: { type: "agent", agentId: f.agentId, runId } });
    expect((await hidden(f.runId)).sort()).toEqual([own, received].sort());

    await db.update(issueComments).set({ authorType: "agent", authorAgentId: f.agentId, authorUserId: null }).where(eq(issueComments.id, own));
    expect(await hidden(f.runId)).toEqual([received]);

    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: f.issueId, wakeCommentIds: [received] } }).where(eq(heartbeatRuns.id, f.runId));
    expect(await hidden(f.runId)).toEqual([]);
    expect(await hidden("not-a-run-id")).toEqual([received]);
    expect(await commentIdsHiddenFromAgentReader(db, { ...scope, reader: { type: "board" } })).toEqual([]);
  });
});
