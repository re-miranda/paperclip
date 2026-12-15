import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents, chatConversations, chatEndpoints, companies, createDb, issues, toolApplications, toolConnections,
} from "@paperclipai/db";
import { issueService } from "../services/issues.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();

// MIR-3279: the route runs this check before it stops a run, so it must give
// the same answer the save would give, and a reviewer waiting in in_review must
// still be woken when its blocker closes.
(support.supported ? describe : describe.skip)("issue reassignment pre-check", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-reassign-precheck-");
    db = createDb(temporary.connectionString);
  }, 30_000);
  afterAll(async () => { await temporary?.cleanup(); });

  async function seed() {
    const companyId = randomUUID(), reviewerId = randomUUID(), coderId = randomUUID();
    const blockerId = randomUUID(), reviewedId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Precheck", issuePrefix: `P${companyId.slice(0, 6)}` });
    await db.insert(agents).values([reviewerId, coderId].map(id => ({
      id, companyId, name: `Agent ${id.slice(0, 4)}`, role: "engineer", status: "idle", adapterType: "process",
      adapterConfig: {}, runtimeConfig: {}, permissions: {},
    })));
    await db.insert(issues).values([
      { id: blockerId, companyId, title: "Blocker", status: "todo" },
      { id: reviewedId, companyId, title: "Under review", status: "in_review", assigneeAgentId: reviewerId },
    ]);
    return { companyId, reviewerId, coderId, blockerId, reviewedId, existing: {
      id: reviewedId, companyId, status: "in_review", assigneeAgentId: reviewerId, assigneeUserId: null, conversationAgentId: null,
    } };
  }

  it("refuses in_progress while a stored blocker is open, and accepts it once the request clears the blockers", async () => {
    const f = await seed();
    const svc = issueService(db);
    await svc.update(f.reviewedId, { blockedByIssueIds: [f.blockerId] });
    const handBack = { status: "in_progress", assigneeAgentId: f.coderId, assigneeUserId: null };

    await expect(svc.assertIssueReassignmentAllowed(f.existing, handBack))
      .rejects.toMatchObject({ status: 422, message: "Issue is blocked by unresolved blockers" });
    await expect(svc.assertIssueReassignmentAllowed(f.existing, { ...handBack, blockedByIssueIds: [] })).resolves.toBeUndefined();
  });

  it("refuses in_progress with a requested open blocker, but not in_review with the same blocker", async () => {
    const f = await seed();
    const svc = issueService(db);
    const next = { assigneeAgentId: f.coderId, assigneeUserId: null, blockedByIssueIds: [f.blockerId] };

    await expect(svc.assertIssueReassignmentAllowed(f.existing, { ...next, status: "in_progress" }))
      .rejects.toMatchObject({ status: 422, details: { unresolvedBlockerIssueIds: [f.blockerId] } });
    await expect(svc.assertIssueReassignmentAllowed(f.existing, { ...next, status: "in_review" })).resolves.toBeUndefined();
  });

  it("refuses two assignees and an unassigned in_progress, as the save does", async () => {
    const f = await seed();
    const svc = issueService(db);
    await expect(svc.assertIssueReassignmentAllowed(f.existing, { status: "in_progress", assigneeAgentId: f.coderId, assigneeUserId: "someone" }))
      .rejects.toMatchObject({ status: 422, message: "Issue can only have one assignee" });
    await expect(svc.assertIssueReassignmentAllowed(f.existing, { status: "in_progress", assigneeAgentId: null, assigneeUserId: null }))
      .rejects.toMatchObject({ status: 422, message: "in_progress issues require an assignee" });
  });

  it("refuses a terminated return assignee with no blockers, with the same answer as the save", async () => {
    const f = await seed();
    const svc = issueService(db);
    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, f.coderId));
    const handBack = { status: "in_progress", assigneeAgentId: f.coderId, assigneeUserId: null };

    await expect(svc.assertIssueReassignmentAllowed(f.existing, handBack)).rejects.toMatchObject({ status: 409 });
    await expect(svc.update(f.reviewedId, { status: "in_progress", assigneeAgentId: f.coderId }))
      .rejects.toMatchObject({ status: 409 });
  });

  it("refuses an agent change on a channel-bound task, as the save does", async () => {
    const f = await seed();
    const svc = issueService(db);
    const applicationId = randomUUID(), connectionId = randomUUID(), endpointId = randomUUID();
    await db.insert(toolApplications).values({ id: applicationId, companyId: f.companyId, name: "Slack", type: "chat" });
    await db.insert(toolConnections).values({ id: connectionId, companyId: f.companyId, applicationId, name: "Slack", uid: connectionId, transport: "chat_sdk", connectionPurpose: "channel" });
    await db.insert(chatEndpoints).values({ id: endpointId, companyId: f.companyId, connectionId, provider: "slack", publicId: endpointId, assignedAgentId: f.reviewerId });
    await db.insert(chatConversations).values({ companyId: f.companyId, endpointId, issueId: f.reviewedId, externalConversationId: "c1", externalLabel: "C1", state: "active" });
    const handBack = { status: "in_progress", assigneeAgentId: f.coderId, assigneeUserId: null };

    await expect(svc.assertIssueReassignmentAllowed(f.existing, handBack))
      .rejects.toMatchObject({ status: 409, details: { code: "chat_binding_agent_locked" } });
    await expect(svc.update(f.reviewedId, { status: "in_progress", assigneeAgentId: f.coderId }))
      .rejects.toMatchObject({ status: 409, details: { code: "chat_binding_agent_locked" } });
    await expect(svc.assertIssueReassignmentAllowed(f.existing, { ...handBack, assigneeAgentId: f.reviewerId }))
      .resolves.toBeUndefined();
  });

  it("refuses moving a conversation task to another agent, as the save does", async () => {
    const f = await seed();
    const svc = issueService(db);
    await db.update(issues)
      .set({ conversationAgentId: f.reviewerId, conversationUserId: "user-1", conversationState: "active" })
      .where(eq(issues.id, f.reviewedId));
    const existing = { ...f.existing, conversationAgentId: f.reviewerId };

    await expect(svc.assertIssueReassignmentAllowed(existing, { status: "in_progress", assigneeAgentId: f.coderId, assigneeUserId: null }))
      .rejects.toMatchObject({ status: 422, message: expect.stringContaining("Conversation identity is fixed") });
    await expect(svc.update(f.reviewedId, { status: "in_progress", assigneeAgentId: f.coderId }))
      .rejects.toMatchObject({ status: 422, message: expect.stringContaining("Conversation identity is fixed") });
  });

  it("gives unknown, self and cyclic blocker lists the same refusal as the save", async () => {
    const f = await seed();
    const svc = issueService(db);
    const handBack = { status: "in_progress", assigneeAgentId: f.coderId, assigneeUserId: null };
    await svc.update(f.blockerId, { blockedByIssueIds: [f.reviewedId] });

    for (const blockedByIssueIds of [[randomUUID()], [f.reviewedId], [f.blockerId]]) {
      const saved = await svc.update(f.reviewedId, { ...handBack, blockedByIssueIds }).catch((error) => error);
      expect(saved).toMatchObject({ status: 422 });
      await expect(svc.assertIssueReassignmentAllowed(f.existing, { ...handBack, blockedByIssueIds }))
        .rejects.toMatchObject({ status: saved.status, message: saved.message });
    }
  });

  it("refuses an unknown blocker id with a non-in_progress status, as the save does", async () => {
    const f = await seed();
    const svc = issueService(db);
    const next = { status: "in_review", assigneeAgentId: f.coderId, assigneeUserId: null, blockedByIssueIds: [randomUUID()] };

    await expect(svc.assertIssueReassignmentAllowed(f.existing, next))
      .rejects.toMatchObject({ status: 422, message: "Blocked-by issues must belong to the same company" });
    await expect(svc.update(f.reviewedId, next))
      .rejects.toMatchObject({ status: 422, message: "Blocked-by issues must belong to the same company" });
  });

  it("wakes a reviewer waiting in in_review when its blocker is done", async () => {
    const f = await seed();
    const svc = issueService(db);
    await svc.update(f.reviewedId, { blockedByIssueIds: [f.blockerId] });
    expect(await svc.listWakeableBlockedDependents(f.blockerId)).toEqual([]);

    await svc.update(f.blockerId, { status: "done" });
    expect(await svc.listWakeableBlockedDependents(f.blockerId)).toEqual([
      expect.objectContaining({ id: f.reviewedId, assigneeAgentId: f.reviewerId, blockerIssueIds: [f.blockerId] }),
    ]);
  });
});
