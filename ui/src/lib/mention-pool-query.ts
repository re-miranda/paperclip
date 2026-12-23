import { queryOptions } from "@tanstack/react-query";
import type { CompactIssue } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";

export const MENTION_POOL_STALE_TIME_MS = 60_000;

/**
 * The newest tasks offered by the "@" picker, in the cheap index form.
 *
 * The picker reads only id, identifier and title. Full rows cost over a second
 * of server time each time a task opened. Same file and key as upstream #25999,
 * so a later release merge can take upstream's version.
 *
 * Example: `useQuery({ ...mentionPoolIndexQuery(companyId), enabled: open })`
 */
export function mentionPoolIndexQuery(companyId: string | null | undefined) {
  return queryOptions<CompactIssue[]>({
    queryKey: companyId
      ? ([...queryKeys.issues.mentionPool(companyId), "index"] as const)
      : (["issues", "mention-pool", "pending", "index"] as const),
    queryFn: () =>
      issuesApi.listCompact(companyId!, {
        projection: "index",
        limit: 100,
        sortField: "updated",
        sortDir: "desc",
      }),
    staleTime: MENTION_POOL_STALE_TIME_MS,
  });
}
