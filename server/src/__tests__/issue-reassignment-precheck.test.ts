import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agents, companies, createDb, issues } from "@paperclipai/db";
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
    return { companyId, reviewerId, coderId, blockerId, reviewedId, existing: { id: reviewedId, companyId } };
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
