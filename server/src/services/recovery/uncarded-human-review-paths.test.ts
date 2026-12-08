import { describe, expect, it } from "vitest";
import { withoutUncardedHumanPaths, type IssueReviewPathFact, type IssueReviewPathFactKind } from "./issue-graph-liveness.js";

function pathOf(kind: IssueReviewPathFactKind): IssueReviewPathFact {
  return { kind, ref: `${kind}-ref`, agentId: null, userId: null, since: null };
}

describe("withoutUncardedHumanPaths", () => {
  const assignedToPerson = { assigneeUserId: "board-user" };

  it("drops every path of a review assigned to a person when no card waits, so a recovery task cannot cover it (MIR-2753)", () => {
    const paths = [pathOf("human_reviewer"), pathOf("recovery"), pathOf("monitor"), pathOf("queued_wake"), pathOf("active_run")];
    expect(withoutUncardedHumanPaths(assignedToPerson, paths)).toEqual([]);
  });

  it.each(["interaction", "approval"] as const)("keeps the paths when a %s card waits", (cardKind) => {
    const paths = [pathOf("human_reviewer"), pathOf(cardKind), pathOf("recovery")];
    expect(withoutUncardedHumanPaths(assignedToPerson, paths)).toEqual(paths);
  });

  it("leaves a review not assigned to a person untouched", () => {
    const paths = [pathOf("recovery"), pathOf("execution_participant")];
    expect(withoutUncardedHumanPaths({ assigneeUserId: null }, paths)).toEqual(paths);
  });
});
