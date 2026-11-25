import { and, eq } from "drizzle-orm";
import {
  heartbeatRuns,
  issueThreadInteractions,
  type Db,
} from "@paperclipai/db";

/** A wake comment as the current wake is about to deliver it. */
export interface WakeCommentRevision {
  id: string;
  createdAt: Date;
  updatedAt: Date;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asRecords(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(asRecord) : [];
}

/**
 * Tell whether a run's saved starting context already carried this exact
 * comment revision. An edited comment is new input, so it never matches.
 *
 * Example: `runContextDeliveredComment(run.contextSnapshot, comment)` is true
 * when the run's continuation history lists the comment with the same edit time.
 */
export function runContextDeliveredComment(
  runContext: unknown,
  comment: WakeCommentRevision,
): boolean {
  const context = asRecord(runContext);
  const updatedAt = comment.updatedAt.toISOString();
  const inHistory = asRecords(
    asRecord(context.executionContinuation).messages,
  ).some(
    (message) =>
      message.id === comment.id &&
      message.updatedAt === updatedAt &&
      message.deleted !== true,
  );
  if (inHistory) return true;
  // The inline wake batch stores no edit time, so it only proves delivery of
  // a comment that was never edited.
  const neverEdited = comment.updatedAt.getTime() === comment.createdAt.getTime();
  return (
    neverEdited &&
    asRecords(asRecord(context.paperclipWake).comments).some(
      (delivered) => delivered.id === comment.id && !delivered.deletedAt,
    )
  );
}

/**
 * For a card-answer wake, return the wake comments that the run which created
 * the card already received in its starting context (MIR-1042). The answer wake
 * re-sends the card's source comment; without this the agent sees a message it
 * already acted on labelled as pending and new.
 *
 * Fails safe: any missing proof (no card, no source run, another agent's run,
 * another task, a run that never started, an edited comment) returns nothing,
 * and the comment keeps its pending label.
 *
 * Example: `await findWakeCommentsDeliveredToCardSourceRun({ db, companyId,
 * agentId, runId, issueId, interactionId, comments })` returns `["comment-1"]`.
 */
export async function findWakeCommentsDeliveredToCardSourceRun(input: {
  db: Db;
  companyId: string;
  agentId: string | null | undefined;
  runId: string | null | undefined;
  issueId: string | null;
  interactionId: string | null;
  comments: WakeCommentRevision[];
}): Promise<string[]> {
  const { db, companyId, agentId, issueId, interactionId } = input;
  if (!agentId || !issueId || !interactionId || input.comments.length === 0)
    return [];
  const [card] = await db
    .select({ sourceRunId: issueThreadInteractions.sourceRunId })
    .from(issueThreadInteractions)
    .where(
      and(
        eq(issueThreadInteractions.companyId, companyId),
        eq(issueThreadInteractions.issueId, issueId),
        eq(issueThreadInteractions.id, interactionId),
      ),
    )
    .limit(1);
  const sourceRunId = card?.sourceRunId ?? null;
  if (!sourceRunId || sourceRunId === input.runId) return [];
  const [sourceRun] = await db
    .select({
      contextSnapshot: heartbeatRuns.contextSnapshot,
      startedAt: heartbeatRuns.startedAt,
    })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, companyId),
        eq(heartbeatRuns.agentId, agentId),
        eq(heartbeatRuns.id, sourceRunId),
      ),
    )
    .limit(1);
  if (!sourceRun?.startedAt) return [];
  if (asRecord(sourceRun.contextSnapshot).issueId !== issueId) return [];
  return input.comments
    .filter((comment) =>
      runContextDeliveredComment(sourceRun.contextSnapshot, comment),
    )
    .map((comment) => comment.id);
}
