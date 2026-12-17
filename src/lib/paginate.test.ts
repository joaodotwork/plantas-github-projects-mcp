import { describe, it, expect, vi } from "vitest";
import type { GraphQLFn } from "./graphql.js";
import { paginate, paginateQuery, type Connection } from "./paginate.js";

/** A fake connection over `total` numbered nodes; cursors are the next index. */
function source(total: number) {
  return vi.fn(async (after: string | null, first: number): Promise<Connection<number>> => {
    const start = after ? Number(after) : 0;
    const end = Math.min(total, start + first);
    return {
      nodes: Array.from({ length: end - start }, (_, i) => start + i),
      pageInfo: { hasNextPage: end < total, endCursor: String(end) },
    };
  });
}

describe("paginate", () => {
  it("returns a single page when there is no next page", async () => {
    const fetchPage = source(3);
    const result = await paginate(fetchPage);
    expect(result).toEqual({ nodes: [0, 1, 2], truncated: false, pages: 1 });
    expect(fetchPage).toHaveBeenCalledWith(null, 100);
  });

  it("follows endCursor until hasNextPage is false", async () => {
    const fetchPage = source(250);
    const result = await paginate(fetchPage);
    expect(result.nodes).toHaveLength(250);
    expect(result.nodes[249]).toBe(249);
    expect(result.truncated).toBe(false);
    expect(result.pages).toBe(3);
    expect(fetchPage.mock.calls.map((c) => c[0])).toEqual([null, "100", "200"]);
  });

  it("stops at maxItems, flags truncation and never over-fetches", async () => {
    const fetchPage = source(250);
    const result = await paginate(fetchPage, { maxItems: 120 });
    expect(result.nodes).toHaveLength(120);
    expect(result.truncated).toBe(true);
    expect(result.pages).toBe(2);
    // Second page only asks for what is still needed.
    expect(fetchPage.mock.calls.map((c) => c[1])).toEqual([100, 20]);
  });

  it("is not truncated when the connection ends exactly at maxItems", async () => {
    const result = await paginate(source(100), { maxItems: 100 });
    expect(result).toMatchObject({ truncated: false, pages: 1 });
    expect(result.nodes).toHaveLength(100);
  });

  it("truncates when a page returns more nodes than asked for", async () => {
    const result = await paginate<number>(
      async () => ({ nodes: [1, 2, 3], pageInfo: { hasNextPage: false, endCursor: null } }),
      { maxItems: 2 }
    );
    expect(result).toEqual({ nodes: [1, 2], truncated: true, pages: 1 });
  });

  it("honours pageSize and clamps it to 1..100", async () => {
    const small = source(5);
    await paginate(small, { pageSize: 2 });
    expect(small.mock.calls.map((c) => c[1])).toEqual([2, 2, 2]);

    const big = source(5);
    await paginate(big, { pageSize: 500 });
    expect(big).toHaveBeenCalledWith(null, 100);

    const zero = source(2);
    await paginate(zero, { pageSize: 0 });
    expect(zero.mock.calls[0][1]).toBe(1);
  });

  it("drops null nodes", async () => {
    const result = await paginate<string>(async () => ({
      nodes: ["a", null, "b"],
      pageInfo: { hasNextPage: false },
    }));
    expect(result.nodes).toEqual(["a", "b"]);
  });

  it("treats a missing connection or pageInfo as the end", async () => {
    expect(await paginate(async () => null)).toEqual({ nodes: [], truncated: false, pages: 1 });
    expect(await paginate(async () => ({ nodes: [1] }))).toEqual({
      nodes: [1],
      truncated: false,
      pages: 1,
    });
  });

  it("throws instead of looping when the cursor does not advance", async () => {
    await expect(
      paginate(async () => ({ nodes: [1], pageInfo: { hasNextPage: true, endCursor: null } }))
    ).rejects.toThrow(/Pagination stalled/);

    await expect(
      paginate(async () => ({ nodes: [1], pageInfo: { hasNextPage: true, endCursor: "same" } }))
    ).rejects.toThrow(/Pagination stalled/);
  });

  it("rejects a non-positive maxItems", async () => {
    await expect(paginate(source(1), { maxItems: 0 })).rejects.toThrow(/maxItems/);
  });

  it("propagates a fetch error", async () => {
    await expect(
      paginate(async () => {
        throw new Error("rate limited");
      })
    ).rejects.toThrow("rate limited");
  });
});

describe("paginateQuery", () => {
  it("passes first/after alongside the caller's variables and selects the connection", async () => {
    const gql = vi
      .fn()
      .mockResolvedValueOnce({
        node: { items: { nodes: [{ id: "a" }], pageInfo: { hasNextPage: true, endCursor: "c1" } } },
      })
      .mockResolvedValueOnce({
        node: { items: { nodes: [{ id: "b" }], pageInfo: { hasNextPage: false, endCursor: "c2" } } },
      });

    const result = await paginateQuery<{ id: string }>(
      gql as unknown as GraphQLFn,
      "query Q",
      { id: "PVT_1" },
      (data) => data.node?.items,
      { pageSize: 50 }
    );

    expect(result.nodes).toEqual([{ id: "a" }, { id: "b" }]);
    expect(gql.mock.calls).toEqual([
      ["query Q", { id: "PVT_1", first: 50, after: null }],
      ["query Q", { id: "PVT_1", first: 50, after: "c1" }],
    ]);
  });
});
