import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { mentionPoolIndexQuery } from "./mention-pool-query";

const fakeIssuesApi = vi.hoisted(() => ({ list: vi.fn(), listCompact: vi.fn() }));
vi.mock("@/api/issues", () => ({ issuesApi: fakeIssuesApi }));

describe("mentionPoolIndexQuery", () => {
  beforeEach(() => vi.resetAllMocks());

  it("reads the index form of the 100 newest tasks, never full rows", async () => {
    fakeIssuesApi.listCompact.mockResolvedValue([{ id: "task-1", identifier: "MIR-1", title: "First" }]);

    const rows = await new QueryClient().fetchQuery(mentionPoolIndexQuery("company-1"));

    expect(rows).toHaveLength(1);
    expect(fakeIssuesApi.listCompact).toHaveBeenCalledExactlyOnceWith("company-1", {
      projection: "index",
      limit: 100,
      sortField: "updated",
      sortDir: "desc",
    });
    expect(fakeIssuesApi.list).not.toHaveBeenCalled();
  });

  it("stays under the mention pool key so live updates still refresh it", () => {
    const poolKey = queryKeys.issues.mentionPool("company-1");
    expect(mentionPoolIndexQuery("company-1").queryKey.slice(0, poolKey.length)).toEqual([...poolKey]);
  });
});
