import type { Db } from "@paperclipai/db";
import { describe, expect, it } from "vitest";
import {
  findWakeCommentsDeliveredToCardSourceRun,
  runContextDeliveredComment,
} from "./delivered-wake-comments.js";

const created = new Date("2026-11-17T10:00:00.000Z");
const origin = { id: "comment-origin", createdAt: created, updatedAt: created };

/** Answers each select in order: first the card, then its source run. */
class FakeCardSourceRunDb {
  selectCount = 0;
  constructor(private readonly results: unknown[][]) {}
  select() {
    this.selectCount += 1;
    const rows = this.results.shift() ?? [];
    const query = {
      from: () => query,
      where: () => query,
      limit: () => Promise.resolve(rows),
    };
    return query;
  }
}

function historyContext(updatedAt: string, issueId = "issue-1") {
  return {
    issueId,
    executionContinuation: {
      messages: [{ id: "comment-origin", updatedAt, deleted: false }],
    },
  };
}

async function deliveredIds(results: unknown[][], runId = "run-answer") {
  const fake = new FakeCardSourceRunDb(results);
  const ids = await findWakeCommentsDeliveredToCardSourceRun({
    db: fake as unknown as Db,
    companyId: "company-1",
    agentId: "agent-1",
    runId,
    issueId: "issue-1",
    interactionId: "card-1",
    comments: [origin],
  });
  return { ids, selectCount: fake.selectCount };
}

describe("runContextDeliveredComment", () => {
  it("matches a comment in the run's continuation history", () => {
    expect(runContextDeliveredComment(historyContext(created.toISOString()), origin)).toBe(true);
  });

  it("matches an unedited comment in the run's inline wake batch", () => {
    const context = { paperclipWake: { comments: [{ id: "comment-origin", deletedAt: null }] } };
    expect(runContextDeliveredComment(context, origin)).toBe(true);
  });

  it("does not match a comment edited after the run received it", () => {
    const edited = { ...origin, updatedAt: new Date("2026-11-17T11:00:00.000Z") };
    expect(runContextDeliveredComment(historyContext(created.toISOString()), edited)).toBe(false);
    const context = { paperclipWake: { comments: [{ id: "comment-origin" }] } };
    expect(runContextDeliveredComment(context, edited)).toBe(false);
  });

  it("does not match a context that never carried the comment", () => {
    expect(runContextDeliveredComment({ wakeCommentIds: ["comment-origin"] }, origin)).toBe(false);
    expect(runContextDeliveredComment(null, origin)).toBe(false);
  });
});

describe("findWakeCommentsDeliveredToCardSourceRun", () => {
  const startedRun = {
    contextSnapshot: historyContext(created.toISOString()),
    startedAt: new Date("2026-11-17T10:01:00.000Z"),
  };

  it("returns the origin comment the card's source run already received", async () => {
    const result = await deliveredIds([[{ sourceRunId: "run-source" }], [startedRun]]);
    expect(result.ids).toEqual(["comment-origin"]);
  });

  it("returns nothing when the source run never received the comment", async () => {
    const run = { ...startedRun, contextSnapshot: { issueId: "issue-1" } };
    expect((await deliveredIds([[{ sourceRunId: "run-source" }], [run]])).ids).toEqual([]);
  });

  it("returns nothing when the card or its source run is unknown", async () => {
    expect((await deliveredIds([[]])).ids).toEqual([]);
    expect((await deliveredIds([[{ sourceRunId: null }]])).ids).toEqual([]);
    // The run query is scoped to this agent: another agent's run returns no row.
    expect((await deliveredIds([[{ sourceRunId: "run-source" }], []])).ids).toEqual([]);
  });

  it("returns nothing for a source run that never started or belongs to another task", async () => {
    const notStarted = { ...startedRun, startedAt: null };
    expect((await deliveredIds([[{ sourceRunId: "run-source" }], [notStarted]])).ids).toEqual([]);
    const otherTask = { ...startedRun, contextSnapshot: historyContext(created.toISOString(), "issue-2") };
    expect((await deliveredIds([[{ sourceRunId: "run-source" }], [otherTask]])).ids).toEqual([]);
  });

  it("does not treat the current run as its own earlier delivery", async () => {
    const result = await deliveredIds([[{ sourceRunId: "run-answer" }], [startedRun]]);
    expect(result).toEqual({ ids: [], selectCount: 1 });
  });

  it("skips the database when the wake is not a card answer", async () => {
    const fake = new FakeCardSourceRunDb([]);
    const ids = await findWakeCommentsDeliveredToCardSourceRun({
      db: fake as unknown as Db, companyId: "company-1", agentId: "agent-1",
      runId: "run-answer", issueId: "issue-1", interactionId: null, comments: [origin],
    });
    expect({ ids, selectCount: fake.selectCount }).toEqual({ ids: [], selectCount: 0 });
  });
});
