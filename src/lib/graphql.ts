import type { graphql } from "@octokit/graphql";

/**
 * The GraphQL client every tool receives. Tools only ever call it as
 * `gql<T>(query, variables)`; tests pass a `vi.fn()` cast to this type.
 */
export type GraphQLFn = typeof graphql;
