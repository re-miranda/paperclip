import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { agentWakeupRequests, heartbeatRuns, issueComments, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { queuedCommentIdsFromRunContext, queuedCommentIdsFromWakePayload } from "./issue-queued-comment-queue.js";

const DEFERRED_WAKE_STATUS = "deferred_issue_execution";

/** Who is reading comments: the request actor's type, agent and run. */
export interface CommentReader {
  type: string;
  agentId?: string | null;
  runId?: string | null;
}

type VisibilityDb = Pick<Db, "select">;

async function parkedCommentIds(db: VisibilityDb, companyId: string, issueId: string | undefined, agentId: string): Promise<string[]> {
  const wakes = await db.select({ payload: agentWakeupRequests.payload }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, agentId),
    eq(agentWakeupRequests.status, DEFERRED_WAKE_STATUS),
    issueId ? sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}` : undefined,
  ));
  // A malformed id can never match a comment row, and Postgres would reject the whole uuid query.
  return [...new Set(wakes.flatMap(wake => queuedCommentIdsFromWakePayload(wake.payload)))].filter(isUuidLike);
}

/** Native Runner runs keep their own steer/first-turn delivery; a run also keeps what its own wake delivered. */
async function readerRunFacts(db: VisibilityDb, companyId: string, runId: string | null | undefined) {
  if (!runId || !isUuidLike(runId)) return { native: false, received: [] as string[] };
  const [run] = await db.select({
    runtimeMode: heartbeatRuns.runtimeMode,
    wakeCommentIds: sql<unknown>`${heartbeatRuns.contextSnapshot} -> 'wakeCommentIds'`,
  }).from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId)));
  return {
    native: run?.runtimeMode === "native",
    received: queuedCommentIdsFromRunContext({ wakeCommentIds: run?.wakeCommentIds }),
  };
}

/**
 * Comment ids an agent reader must not see yet: comments parked in a deferred
 * wake for that same agent on that task (MIR-1976). A busy legacy run
 * (`claude_local`, `codex_local`) could read such a comment through the comment
 * routes, answer it, and then receive it again when the parked wake was
 * promoted. The parked wake is the only source of truth, so a comment shows
 * again as soon as the wake is promoted, steered or cancelled.
 *
 * Never hides from board users, other agents, native Runner runs, a run whose
 * own starting wake carried the comment, or the agent's own comments.
 *
 * Leave `issueId` out to cover every task of the company (company-wide reads).
 *
 * Example: `await commentIdsHiddenFromAgentReader(db, { companyId, issueId,
 * reader: req.actor })` returns `["<queued comment id>"]` for the busy agent
 * and `[]` for everyone else.
 */
export async function commentIdsHiddenFromAgentReader(db: VisibilityDb, input: {
  companyId: string; issueId?: string; reader: CommentReader;
}): Promise<string[]> {
  const { companyId, issueId, reader } = input;
  if (reader.type !== "agent" || !reader.agentId) return [];
  const parked = await parkedCommentIds(db, companyId, issueId, reader.agentId);
  if (parked.length === 0) return [];
  const run = await readerRunFacts(db, companyId, reader.runId);
  const candidates = run.native ? [] : parked.filter(id => !run.received.includes(id));
  if (candidates.length === 0) return [];
  const rows = await db.select({ id: issueComments.id }).from(issueComments).where(and(
    eq(issueComments.companyId, companyId), issueId ? eq(issueComments.issueId, issueId) : undefined,
    inArray(issueComments.id, candidates),
    or(isNull(issueComments.authorAgentId), ne(issueComments.authorAgentId, reader.agentId)),
  ));
  return rows.map(row => row.id);
}
