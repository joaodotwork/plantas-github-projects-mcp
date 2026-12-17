import type { GraphQLFn } from "./graphql.js";

/**
 * Verification of a restore: after item values are written back, read them
 * again, compare against what the snapshot says they should be, and write
 * again any that are not there.
 *
 * Why: in a live run `add_iteration` once reported every assignment restored
 * while one item's iteration was in fact missing afterwards (1 run in 9, not
 * reproduced; replaying the snapshot fixed it). Every write had been accepted
 * by the API, so an accepted write is not proof that the value is in place.
 * The cause was not established; a lost write or eventual consistency on
 * GitHub's side are the suspects, and a bounded retry covers both.
 */

/**
 * Tunable so tests need not wait. `retries` is the number of extra write
 * rounds after the first check; `delayMs` is slept before each of them (never
 * before the first check, so a restore that verifies first time costs one read
 * and no sleep).
 */
export const restoreVerification = {
  retries: 2,
  delayMs: 1000,
};

/** GitHub's limit on the `ids` argument of `nodes(ids:)`. */
const NODES_PER_REQUEST = 100;

export interface VerifyOutcome<T> {
  /** Entries confirmed in place by a read. */
  verified: T[];
  /** Entries (verified or not in the end) that needed at least one extra write. */
  retried: T[];
  /** Entries still not in place after every retry, with the reason. */
  missing: Array<{ entry: T; reason: string }>;
  /** Entries whose state is unknown because the verifying read itself failed. */
  unverified: T[];
  /** Why the verifying read failed, when it did. */
  verificationError?: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Check `entries` (the ones whose write the API accepted) and re-write the
 * ones that are not in place, up to `restoreVerification.retries` times.
 *
 * `read` returns the current value per item ID; `matches` says whether an
 * entry's value is in place; `rewrite` writes one entry again and throws when
 * the API refuses.
 */
export async function verifyAndRetry<T extends { itemId: string }, V>(options: {
  entries: T[];
  read: (itemIds: string[]) => Promise<Map<string, V>>;
  matches: (entry: T, current: V | undefined) => boolean;
  rewrite: (entry: T) => Promise<void>;
  /** How to recover by hand, appended to the reason of each missing entry. */
  recovery?: string;
}): Promise<VerifyOutcome<T>> {
  const outcome: VerifyOutcome<T> = { verified: [], retried: [], missing: [], unverified: [] };
  const { retries, delayMs } = restoreVerification;
  const lastWriteError = new Map<string, string>();
  let pending = options.entries;

  for (let attempt = 0; pending.length > 0; attempt++) {
    let current: Map<string, V>;
    try {
      current = await options.read(pending.map((entry) => entry.itemId));
    } catch (error) {
      outcome.unverified = pending;
      outcome.verificationError = errorText(error);
      return outcome;
    }

    const still: T[] = [];
    for (const entry of pending) {
      (options.matches(entry, current.get(entry.itemId)) ? outcome.verified : still).push(entry);
    }
    if (still.length === 0) break;

    if (attempt >= retries) {
      for (const entry of still) {
        const writeError = lastWriteError.get(entry.itemId);
        outcome.missing.push({
          entry,
          reason:
            `The value is not on the item after ${retries} ${retries === 1 ? "retry" : "retries"}` +
            (writeError ? ` (last write failed: ${writeError})` : " (every write was accepted by the API)") +
            (options.recovery ? `. ${options.recovery}` : ""),
        });
      }
      break;
    }

    if (attempt === 0) outcome.retried = [...still];
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    for (const entry of still) {
      try {
        await options.rewrite(entry);
        lastWriteError.delete(entry.itemId);
      } catch (error) {
        lastWriteError.set(entry.itemId, errorText(error));
      }
    }
    pending = still;
  }

  return outcome;
}

/**
 * Read one field's value for the given project items, by item ID, in requests
 * of 100. `valueSelection` is the selection inside `fieldValueByName`. Works
 * for archived items too. Items that no longer exist are simply absent.
 */
export async function readItemFieldValues(
  gql: GraphQLFn,
  itemIds: string[],
  fieldName: string,
  valueSelection: string,
): Promise<Map<string, any>> {
  const out = new Map<string, any>();
  for (let start = 0; start < itemIds.length; start += NODES_PER_REQUEST) {
    const result = await gql<any>(
      `
      query($ids: [ID!]!, $fieldName: String!) {
        nodes(ids: $ids) {
          ... on ProjectV2Item {
            id
            fieldValueByName(name: $fieldName) {
              ${valueSelection}
            }
          }
        }
      }
    `,
      { ids: itemIds.slice(start, start + NODES_PER_REQUEST), fieldName },
    );
    for (const node of result?.nodes ?? []) {
      if (node?.id) out.set(node.id, node.fieldValueByName ?? null);
    }
  }
  return out;
}
