import { describe, expect, it } from "vitest";
import { shouldWakeAssigneeForIssueComment } from "./issue-comment-wakeup.js";

describe("shouldWakeAssigneeForIssueComment", () => {
  it("suppresses explicit resume from the run that currently owns the issue", () => {
    expect(
      shouldWakeAssigneeForIssueComment({
        selfComment: true,
        resumeRequested: true,
        commentCreatedByRunId: "run-current",
        issueAtCommentStart: {
          checkoutRunId: "run-current",
          executionRunId: "run-current",
        },
        reopened: false,
        currentStatus: "in_progress",
      }),
    ).toBe(false);
  });

  it("preserves explicit resume from a completed prior run", () => {
    expect(
      shouldWakeAssigneeForIssueComment({
        selfComment: true,
        resumeRequested: true,
        commentCreatedByRunId: "run-prior",
        issueAtCommentStart: {
          checkoutRunId: "run-current",
          executionRunId: "run-current",
        },
        reopened: false,
        currentStatus: "in_progress",
      }),
    ).toBe(true);
  });

  it("keeps ordinary self-comments inert", () => {
    expect(
      shouldWakeAssigneeForIssueComment({
        selfComment: true,
        resumeRequested: false,
        commentCreatedByRunId: "run-prior",
        issueAtCommentStart: {},
        reopened: false,
        currentStatus: "in_progress",
      }),
    ).toBe(false);
  });

  it("does not wake a closed issue unless the comment reopened it", () => {
    const base = {
      selfComment: false,
      resumeRequested: false,
      issueAtCommentStart: {},
      currentStatus: "done",
    };
    expect(
      shouldWakeAssigneeForIssueComment({ ...base, reopened: false }),
    ).toBe(false);
    expect(shouldWakeAssigneeForIssueComment({ ...base, reopened: true })).toBe(
      true,
    );
  });

  it("does not wake a review participant whose review cap is used up (MIR-2753)", () => {
    const base = {
      selfComment: false,
      resumeRequested: false,
      issueAtCommentStart: {},
      reopened: false,
      currentStatus: "in_review",
    };
    expect(shouldWakeAssigneeForIssueComment({ ...base, reviewCapBlocksWake: true })).toBe(false);
    expect(shouldWakeAssigneeForIssueComment({ ...base, reviewCapBlocksWake: false })).toBe(true);
    expect(shouldWakeAssigneeForIssueComment(base)).toBe(true);
  });

  it("still wakes when the comment itself reopened the task", () => {
    expect(
      shouldWakeAssigneeForIssueComment({
        selfComment: false,
        resumeRequested: false,
        issueAtCommentStart: {},
        reopened: true,
        currentStatus: "todo",
        reviewCapBlocksWake: true,
      }),
    ).toBe(true);
  });
});
