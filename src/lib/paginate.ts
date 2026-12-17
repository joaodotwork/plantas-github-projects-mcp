import type { GraphQLFn } from "./graphql.js";

export interface PageInfo {
  hasNextPage: boolean;
  endCursor?: string | null;
}

/** A GraphQL connection selected as `{ nodes { ... } pageInfo { hasNextPage endCursor } }`. */
export interface Connection<T> {
  nodes?: Array<T | null> | null;
  pageInfo?: PageInfo | null;
}

export interface PaginateOptions {
  /** Stop once this many nodes are collected. Default 1000. */
  maxItems?: number;
  /** Nodes requested per page, clamped to GitHub's 1..100. Default 100. */
  pageSize?: number;
}

export interface PaginateResult<T> {
  /** Collected nodes, in order, null nodes dropped. Never longer than `maxItems`. */
  nodes: T[];
  /** True when the connection had more nodes than `maxItems` allowed. */
  truncated: boolean;
  /** Number of requests made. */
  pages: number;
}

export const DEFAULT_MAX_ITEMS = 1000;
export const MAX_PAGE_SIZE = 100;

/**
 * Walk a cursor-paginated GraphQL connection.
 *
 * `fetchPage(after, first)` runs one request and returns the connection
 * (`after` is null for the first page). `first` never asks for more than is
 * still needed to reach `maxItems`. Stops when `hasNextPage` is false, when
 * the connection or its `pageInfo` is missing, or when `maxItems` is reached.
 */
export async function paginate<T>(
  fetchPage: (
    after: string | null,
    first: number
  ) => Promise<Connection<T> | null | undefined>,
  options: PaginateOptions = {}
): Promise<PaginateResult<T>> {
  const maxItems = options.maxItems ?? DEFAULT_MAX_ITEMS;
  if (!Number.isInteger(maxItems) || maxItems < 1) {
    throw new Error(`maxItems must be a positive integer, got ${maxItems}`);
  }
  const pageSize = Math.min(
    MAX_PAGE_SIZE,
    Math.max(1, Math.floor(options.pageSize ?? MAX_PAGE_SIZE))
  );

  const nodes: T[] = [];
  let after: string | null = null;
  let pages = 0;

  for (;;) {
    const first = Math.min(pageSize, maxItems - nodes.length);
    const connection = await fetchPage(after, first);
    pages++;

    for (const node of connection?.nodes ?? []) {
      if (node == null) continue;
      if (nodes.length >= maxItems) {
        return { nodes, truncated: true, pages };
      }
      nodes.push(node);
    }

    const pageInfo = connection?.pageInfo;
    if (!pageInfo?.hasNextPage) {
      return { nodes, truncated: false, pages };
    }
    if (nodes.length >= maxItems) {
      return { nodes, truncated: true, pages };
    }
    if (!pageInfo.endCursor || pageInfo.endCursor === after) {
      throw new Error(
        "Pagination stalled: hasNextPage is true but endCursor is missing or unchanged. Select pageInfo { hasNextPage endCursor } on the connection."
      );
    }
    after = pageInfo.endCursor;
  }
}

/**
 * Paginate a query that declares `$first: Int!` and `$after: String` and uses
 * them on exactly one connection. `select` picks that connection out of each
 * response.
 *
 *   const { nodes } = await paginateQuery<Item>(
 *     gql,
 *     `query($id: ID!, $first: Int!, $after: String) {
 *        node(id: $id) { ... on ProjectV2 {
 *          items(first: $first, after: $after) {
 *            nodes { id } pageInfo { hasNextPage endCursor }
 *          } } } }`,
 *     { id },
 *     (data) => data.node?.items,
 *     { maxItems: 500 }
 *   );
 */
export function paginateQuery<T>(
  gql: GraphQLFn,
  query: string,
  variables: Record<string, unknown>,
  select: (data: any) => Connection<T> | null | undefined,
  options: PaginateOptions = {}
): Promise<PaginateResult<T>> {
  return paginate<T>(
    async (after, first) =>
      select(await gql<any>(query, { ...variables, first, after })),
    options
  );
}
