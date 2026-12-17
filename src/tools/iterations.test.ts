import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  createIterationField,
  assignIssueToIteration,
  addIteration,
  updateIteration,
  restoreIterationSnapshot,
  countByIteration,
  getProjectId,
  type GraphQLFn,
} from "./iterations.js";
import {
  writeIterationSnapshot,
  readIterationSnapshot,
} from "./iteration-snapshots.js";
import { restoreVerification } from "../lib/verify-restore.js";

// The real store writes under ~/.config; these tests only care that it is called
// with the right payload at the right point in the sequence.
vi.mock("./iteration-snapshots.js", () => ({
  writeIterationSnapshot: vi.fn(() => "/snap/fake-snapshot.json"),
  readIterationSnapshot: vi.fn(),
}));

const mockWrite = vi.mocked(writeIterationSnapshot);
const mockRead = vi.mocked(readIterationSnapshot);

beforeEach(() => {
  // No real waiting between restore retries.
  restoreVerification.delayMs = 0;
  restoreVerification.retries = 2;
  mockWrite.mockClear();
  mockWrite.mockReturnValue("/snap/fake-snapshot.json");
  mockRead.mockReset();
});

/**
 * The verifying read that follows a restore (`nodes(ids:)`), answered the way
 * GitHub does when every write landed: each item holds the iteration id of the
 * last `updateProjectV2ItemFieldValue` the mock received for it. `lost` names
 * items whose value did not stick.
 */
function verifyReadEchoingWrites(mock: ReturnType<typeof vi.fn>, lost: string[] = []) {
  return (_query: string, variables: any) => {
    const written = new Map<string, string>();
    for (const [query, vars] of mock.mock.calls as Array<[string, any]>) {
      if (query.includes("updateProjectV2ItemFieldValue")) {
        written.set(vars.itemId, vars.iterationId);
      }
    }
    return Promise.resolve({
      nodes: (variables.ids as string[]).map((id) => ({
        id,
        fieldValueByName:
          written.has(id) && !lost.includes(id)
            ? { iterationId: written.get(id), title: "ignored" }
            : null,
      })),
    });
  };
}

const SET_VALUE_OK = { updateProjectV2ItemFieldValue: { projectV2Item: { id: "item" } } };

// Helpers to capture what was sent to the GraphQL client
function captureCall(mock: ReturnType<typeof vi.fn>, callIndex: number) {
  const call = mock.mock.calls[callIndex];
  return { query: call[0] as string, variables: call[1] as Record<string, unknown> };
}

describe("createIterationField", () => {
  const INPUT = {
    projectId: "proj-xyz",
    fieldName: "Sprint",
    duration: 7,
    startDate: "2026-03-02",
    iterations: [{ title: "Sprint 1", startDate: "2026-03-02", duration: 7 }],
  };

  function createdField(iterations: unknown[] = []) {
    return {
      createProjectV2Field: {
        projectV2Field: { id: "field-abc", name: "Sprint", configuration: { iterations } },
      },
    };
  }

  // Regression for #21/#22: this used to be create-then-configure. When step 2 failed the
  // field survived empty, and the retry died with "Name has already been taken". The live
  // schema accepts `iterationConfiguration` on CreateProjectV2FieldInput, so one call does it.
  it("creates the field and its iterations in a single mutation", async () => {
    const gql = vi.fn().mockResolvedValueOnce(createdField(INPUT.iterations)) as unknown as GraphQLFn;

    await createIterationField(gql, INPUT);

    expect(vi.mocked(gql)).toHaveBeenCalledTimes(1);
    const { query } = captureCall(vi.mocked(gql), 0);
    expect(query).toContain("createProjectV2Field");
    expect(query).not.toContain("updateProjectV2Field");
  });

  it("passes projectId, name, dataType and the iteration configuration together", async () => {
    const gql = vi.fn().mockResolvedValueOnce(createdField(INPUT.iterations)) as unknown as GraphQLFn;

    await createIterationField(gql, INPUT);

    const { query, variables } = captureCall(vi.mocked(gql), 0);
    expect(query).toContain("dataType: ITERATION");
    expect(variables).toEqual({
      projectId: "proj-xyz",
      name: "Sprint",
      duration: 7,
      startDate: "2026-03-02",
      iterations: INPUT.iterations,
    });
  });

  // Regression: the mutation previously declared
  // `[ProjectV2IterationFieldConfigurationIterationInput!]!`, a type that does not exist in
  // GitHub's schema. The real type, confirmed by live introspection, is `[ProjectV2Iteration!]!`.
  it("declares the real ProjectV2Iteration input type", async () => {
    const gql = vi.fn().mockResolvedValueOnce(createdField()) as unknown as GraphQLFn;

    await createIterationField(gql, INPUT);

    const { query } = captureCall(vi.mocked(gql), 0);
    expect(query).toContain("[ProjectV2Iteration!]!");
    expect(query).not.toContain("ProjectV2IterationFieldConfigurationIterationInput");
  });

  it("returns the created field with its populated configuration", async () => {
    const gql = vi.fn().mockResolvedValueOnce(createdField(INPUT.iterations)) as unknown as GraphQLFn;

    const field = await createIterationField(gql, INPUT);

    expect(field).toMatchObject({
      id: "field-abc",
      name: "Sprint",
      configuration: { iterations: INPUT.iterations },
    });
  });

  // The partial-state hazard from #21/#22: an earlier run left an empty field behind, so the
  // retry must be able to adopt it rather than dead-ending on the duplicate name.
  // Found in the live run: an iteration already in the past was created but
  // missing from the result, because GitHub files it under completedIterations.
  it("returns completed iterations too", async () => {
    const past = { id: "it-past", title: "Sprint 0", startDate: "2020-01-06", duration: 7 };
    const gql = vi.fn().mockResolvedValueOnce({
      createProjectV2Field: {
        projectV2Field: {
          id: "field-abc",
          name: "Sprint",
          configuration: { duration: 7, startDay: 1, iterations: INPUT.iterations, completedIterations: [past] },
        },
      },
    }) as unknown as GraphQLFn;

    const field = await createIterationField(gql, INPUT);

    const { query } = captureCall(vi.mocked(gql), 0);
    expect(query).toMatch(/completedIterations\s*\{\s*id\s+title\s+startDate\s+duration\s*\}/);
    expect(field.configuration.completedIterations).toEqual([past]);
    expect(field.configuration.iterations).toEqual(INPUT.iterations);
  });

  it("asks for completed iterations when it adopts a stranded field as well", async () => {
    const gql = vi.fn()
      .mockRejectedValueOnce(new Error("Name has already been taken"))
      .mockResolvedValueOnce({
        node: { fields: { nodes: [{ id: "field-old", name: "Sprint", configuration: { iterations: [], completedIterations: [] } }] } },
      })
      .mockResolvedValueOnce({
        updateProjectV2Field: { projectV2Field: { id: "field-old", name: "Sprint", configuration: { iterations: [], completedIterations: [] } } },
      }) as unknown as GraphQLFn;

    await createIterationField(gql, INPUT);
    expect(captureCall(vi.mocked(gql), 2).query).toMatch(/completedIterations\s*\{\s*id\s+title/);
  });

  it("adopts an existing field of the same name instead of failing on the duplicate", async () => {
    const gql = vi.fn()
      .mockRejectedValueOnce(new Error("Name has already been taken"))
      // field lookup
      .mockResolvedValueOnce({
        node: {
          fields: {
            nodes: [
              { id: "field-stranded", name: "Sprint", configuration: { duration: 7, startDay: 1, iterations: [], completedIterations: [] } },
            ],
          },
        },
      })
      // configure the adopted field
      .mockResolvedValueOnce({
        updateProjectV2Field: {
          projectV2Field: {
            id: "field-stranded",
            name: "Sprint",
            configuration: { iterations: INPUT.iterations },
          },
        },
      }) as unknown as GraphQLFn;

    const field = await createIterationField(gql, INPUT);

    expect(field).toMatchObject({ id: "field-stranded", adopted: true });
    const { query, variables } = captureCall(vi.mocked(gql), 2);
    expect(query).toContain("updateProjectV2Field");
    expect(variables).toMatchObject({ fieldId: "field-stranded", iterations: INPUT.iterations });
  });

  // Adoption must never overwrite a field that already holds iterations — that would wipe
  // every assignment on it. Populated fields belong to add_iteration/update_iteration.
  it("refuses to adopt a field that already has iterations", async () => {
    const gql = vi.fn()
      .mockRejectedValueOnce(new Error("Name has already been taken"))
      .mockResolvedValueOnce({
        node: {
          fields: {
            nodes: [
              {
                id: "field-populated",
                name: "Sprint",
                configuration: {
                  duration: 7,
                  startDay: 1,
                  iterations: [{ id: "i1", title: "Sprint 1", startDate: "2026-03-02", duration: 7 }],
                  completedIterations: [],
                },
              },
            ],
          },
        },
      }) as unknown as GraphQLFn;

    await expect(createIterationField(gql, INPUT)).rejects.toThrow(
      /already exists with iterations/
    );
    // Lookup only — no mutation against the populated field.
    expect(vi.mocked(gql)).toHaveBeenCalledTimes(2);
  });

  it("refuses to adopt a field whose iterations are all completed", async () => {
    const gql = vi.fn()
      .mockRejectedValueOnce(new Error("Name has already been taken"))
      .mockResolvedValueOnce({
        node: {
          fields: {
            nodes: [
              {
                id: "field-historic",
                name: "Sprint",
                configuration: {
                  duration: 7,
                  startDay: 1,
                  iterations: [],
                  completedIterations: [
                    { id: "i0", title: "Sprint 0", startDate: "2026-02-23", duration: 7 },
                  ],
                },
              },
            ],
          },
        },
      }) as unknown as GraphQLFn;

    await expect(createIterationField(gql, INPUT)).rejects.toThrow(
      /already exists with iterations/
    );
    expect(vi.mocked(gql)).toHaveBeenCalledTimes(2);
  });

  it("rethrows a duplicate-name error when no matching field can be found", async () => {
    const gql = vi.fn()
      .mockRejectedValueOnce(new Error("Name has already been taken"))
      .mockResolvedValueOnce({ node: { fields: { nodes: [] } } }) as unknown as GraphQLFn;

    await expect(createIterationField(gql, INPUT)).rejects.toThrow(
      "Name has already been taken"
    );
  });

  it("does not swallow unrelated failures", async () => {
    const gql = vi.fn()
      .mockRejectedValueOnce(new Error("Resource not accessible by integration")) as unknown as GraphQLFn;

    await expect(createIterationField(gql, INPUT)).rejects.toThrow(
      "Resource not accessible by integration"
    );
    expect(vi.mocked(gql)).toHaveBeenCalledTimes(1);
  });
});

describe("assignIssueToIteration", () => {
  it("resolves itemId and projectId before calling the mutation", async () => {
    const gql = vi.fn()
      // getProjectItemId query
      .mockResolvedValueOnce({
        repository: {
          issueOrPullRequest: {
            __typename: "Issue",
            projectItems: {
              nodes: [{ id: "item-789", project: { number: 5 } }],
            },
          },
        },
      })
      // getProjectId query
      .mockResolvedValueOnce({ repositoryOwner: { projectV2: { id: "proj-456" } } })
      // updateProjectV2ItemFieldValue mutation
      .mockResolvedValueOnce({
        updateProjectV2ItemFieldValue: { projectV2Item: { id: "item-789" } },
      }) as unknown as GraphQLFn;

    await assignIssueToIteration(gql, {
      owner: "octocat",
      repo: "hello-world",
      projectNumber: 5,
      issueNumber: 42,
      fieldId: "field-123",
      iterationId: "iter-456",
    });

    const { query, variables } = captureCall(vi.mocked(gql), 2);

    // Mutation must NOT pass owner/repo/issueNumber directly
    expect(query).not.toContain("$owner");
    expect(query).not.toContain("$repo");
    expect(query).not.toContain("$issueNumber");

    // Mutation must use the resolved IDs
    expect(variables).toEqual({
      projectId: "proj-456",
      itemId: "item-789",
      fieldId: "field-123",
      iterationId: "iter-456",
    });
  });

  it("looks up itemId using the correct issue query variables", async () => {
    const gql = vi.fn()
      .mockResolvedValueOnce({
        repository: {
          issueOrPullRequest: {
            __typename: "Issue",
            projectItems: { nodes: [{ id: "item-1", project: { number: 3 } }] },
          },
        },
      })
      .mockResolvedValueOnce({ repositoryOwner: { projectV2: { id: "proj-1" } } })
      .mockResolvedValueOnce({
        updateProjectV2ItemFieldValue: { projectV2Item: { id: "item-1" } },
      }) as unknown as GraphQLFn;

    await assignIssueToIteration(gql, {
      owner: "myorg",
      repo: "myrepo",
      projectNumber: 3,
      issueNumber: 10,
      fieldId: "f-1",
      iterationId: "i-1",
    });

    const { variables: lookupVars } = captureCall(vi.mocked(gql), 0);
    expect(lookupVars).toMatchObject({ owner: "myorg", repo: "myrepo", issueNumber: 10 });
  });

  it("throws if the issue is not found in the project", async () => {
    const gql = vi.fn().mockResolvedValueOnce({
      repository: {
        issueOrPullRequest: {
          __typename: "Issue",
          projectItems: { nodes: [{ id: "item-other", project: { number: 99 } }] },
        },
      },
    }) as unknown as GraphQLFn;

    await expect(
      assignIssueToIteration(gql, {
        owner: "octocat",
        repo: "hello-world",
        projectNumber: 5,
        issueNumber: 42,
        fieldId: "f-1",
        iterationId: "i-1",
      })
    ).rejects.toThrow("Issue #42 not found in project #5");
  });

  // Regression for #20/#25: the lookup used `repository.issue(number:)`, so any PR on the
  // board failed with "Could not resolve to an Issue with the number of N".
  it("resolves pull request items, not just issues", async () => {
    const gql = vi.fn()
      .mockResolvedValueOnce({
        repository: {
          issueOrPullRequest: {
            __typename: "PullRequest",
            projectItems: { nodes: [{ id: "item-pr", project: { number: 8 } }] },
          },
        },
      })
      .mockResolvedValueOnce({ repositoryOwner: { projectV2: { id: "proj-8" } } })
      .mockResolvedValueOnce({
        updateProjectV2ItemFieldValue: { projectV2Item: { id: "item-pr" } },
      }) as unknown as GraphQLFn;

    const result = await assignIssueToIteration(gql, {
      owner: "netliferesearch",
      repo: "the-vanguard",
      projectNumber: 8,
      issueNumber: 21,
      fieldId: "f-1",
      iterationId: "i-1",
    });

    expect(result).toEqual({ id: "item-pr" });
    const { variables } = captureCall(vi.mocked(gql), 2);
    expect(variables).toMatchObject({ itemId: "item-pr", projectId: "proj-8" });
  });

  it("queries issueOrPullRequest with fragments for both content types", async () => {
    const gql = vi.fn()
      .mockResolvedValueOnce({
        repository: {
          issueOrPullRequest: {
            __typename: "PullRequest",
            projectItems: { nodes: [{ id: "item-pr", project: { number: 8 } }] },
          },
        },
      })
      .mockResolvedValueOnce({ repositoryOwner: { projectV2: { id: "proj-8" } } })
      .mockResolvedValueOnce({
        updateProjectV2ItemFieldValue: { projectV2Item: { id: "item-pr" } },
      }) as unknown as GraphQLFn;

    await assignIssueToIteration(gql, {
      owner: "o",
      repo: "r",
      projectNumber: 8,
      issueNumber: 21,
      fieldId: "f-1",
      iterationId: "i-1",
    });

    const { query } = captureCall(vi.mocked(gql), 0);
    expect(query).toContain("issueOrPullRequest");
    expect(query).toContain("... on Issue");
    expect(query).toContain("... on PullRequest");
    // `issue(number:)` was the bug — it must be gone.
    expect(query).not.toMatch(/\bissue\(number:/);
  });

  it("names the content type in the not-on-board error", async () => {
    const gql = vi.fn().mockResolvedValueOnce({
      repository: {
        issueOrPullRequest: {
          __typename: "PullRequest",
          projectItems: { nodes: [] },
        },
      },
    }) as unknown as GraphQLFn;

    await expect(
      assignIssueToIteration(gql, {
        owner: "o",
        repo: "r",
        projectNumber: 8,
        issueNumber: 21,
        fieldId: "f-1",
        iterationId: "i-1",
      })
    ).rejects.toThrow("Pull request #21 not found in project #8");
  });

  it("throws a clear error when the number matches neither an issue nor a PR", async () => {
    const gql = vi.fn().mockResolvedValueOnce({
      repository: { issueOrPullRequest: null },
    }) as unknown as GraphQLFn;

    await expect(
      assignIssueToIteration(gql, {
        owner: "o",
        repo: "r",
        projectNumber: 8,
        issueNumber: 9999,
        fieldId: "f-1",
        iterationId: "i-1",
      })
    ).rejects.toThrow("No issue or pull request #9999 in o/r");
  });

  it("skips the lookup when an itemId is supplied directly", async () => {
    const gql = vi.fn()
      .mockResolvedValueOnce({ repositoryOwner: { projectV2: { id: "proj-8" } } })
      .mockResolvedValueOnce({
        updateProjectV2ItemFieldValue: { projectV2Item: { id: "PVTI_direct" } },
      }) as unknown as GraphQLFn;

    await assignIssueToIteration(gql, {
      owner: "o",
      projectNumber: 8,
      itemId: "PVTI_direct",
      fieldId: "f-1",
      iterationId: "i-1",
    });

    expect(vi.mocked(gql)).toHaveBeenCalledTimes(2);
    const { variables } = captureCall(vi.mocked(gql), 1);
    expect(variables).toMatchObject({ itemId: "PVTI_direct", projectId: "proj-8" });
  });

  it("skips project resolution when a projectId is supplied", async () => {
    const gql = vi.fn().mockResolvedValueOnce({
      updateProjectV2ItemFieldValue: { projectV2Item: { id: "PVTI_direct" } },
    }) as unknown as GraphQLFn;

    await assignIssueToIteration(gql, {
      projectId: "PVT_given",
      itemId: "PVTI_direct",
      fieldId: "f-1",
      iterationId: "i-1",
    });

    expect(vi.mocked(gql)).toHaveBeenCalledTimes(1);
    const { variables } = captureCall(vi.mocked(gql), 0);
    expect(variables).toMatchObject({ projectId: "PVT_given", itemId: "PVTI_direct" });
  });

  it("rejects input that identifies neither an item nor an issue number", async () => {
    const gql = vi.fn() as unknown as GraphQLFn;

    await expect(
      assignIssueToIteration(gql, {
        projectId: "PVT_given",
        fieldId: "f-1",
        iterationId: "i-1",
      })
    ).rejects.toThrow(/itemId/);

    expect(vi.mocked(gql)).not.toHaveBeenCalled();
  });

  it("rejects input with no way to resolve the project", async () => {
    const gql = vi.fn() as unknown as GraphQLFn;

    await expect(
      assignIssueToIteration(gql, {
        itemId: "PVTI_direct",
        fieldId: "f-1",
        iterationId: "i-1",
      })
    ).rejects.toThrow(/projectId/);

    expect(vi.mocked(gql)).not.toHaveBeenCalled();
  });
});

describe("getProjectId (org support)", () => {
  it("uses repositoryOwner instead of user in the query", async () => {
    const gql = vi.fn().mockResolvedValueOnce({
      repositoryOwner: { projectV2: { id: "proj-org-1" } },
    }) as unknown as GraphQLFn;

    await getProjectId(gql, "netliferesearch", 3);

    const { query } = captureCall(vi.mocked(gql), 0);
    expect(query).toContain("repositoryOwner(login: $owner)");
    expect(query).not.toContain("user(login: $owner)");
  });

  it("includes inline fragments for both User and Organization", async () => {
    const gql = vi.fn().mockResolvedValueOnce({
      repositoryOwner: { projectV2: { id: "proj-org-2" } },
    }) as unknown as GraphQLFn;

    await getProjectId(gql, "netliferesearch", 3);

    const { query } = captureCall(vi.mocked(gql), 0);
    expect(query).toContain("... on User");
    expect(query).toContain("... on Organization");
  });

  it("resolves project ID for an org owner", async () => {
    const gql = vi.fn().mockResolvedValueOnce({
      repositoryOwner: { projectV2: { id: "proj-org-abc" } },
    }) as unknown as GraphQLFn;

    const id = await getProjectId(gql, "netliferesearch", 3);

    expect(id).toBe("proj-org-abc");
  });

  it("resolves project ID for a user owner", async () => {
    const gql = vi.fn().mockResolvedValueOnce({
      repositoryOwner: { projectV2: { id: "proj-user-xyz" } },
    }) as unknown as GraphQLFn;

    const id = await getProjectId(gql, "octocat", 7);

    expect(id).toBe("proj-user-xyz");
  });
});

type Iter = { id: string; title: string; startDate: string; duration: number };

/**
 * Mock the three-call sequence every field update now performs:
 *   1. getIterationFieldConfig query
 *   2. snapshotIterationAssignments query
 *   3. updateProjectV2Field mutation
 * followed by one restore mutation per snapshotted assignment and, when there
 * was anything to restore, the read that verifies it.
 *
 * The config shape mirrors GitHub's real schema: `ProjectV2IterationFieldConfiguration`
 * exposes `duration`, `startDay`, `iterations`, `completedIterations` — and notably
 * NO `startDate`. Querying `startDate` there is what made these tools fail in production.
 */
function mockWithFieldConfig(
  existingIterations: Iter[],
  mutationResult: any,
  opts: {
    completedIterations?: Iter[];
    assignments?: Array<{ itemId: string; number: number; title: string }>;
  } = {},
) {
  const assignments = opts.assignments ?? [];
  const mock = vi.fn()
    // 1. getIterationFieldConfig
    .mockResolvedValueOnce({
      node: {
        fields: {
          nodes: [
            {
              id: "field-abc",
              name: "Sprint",
              configuration: {
                duration: 7,
                startDay: 1,
                iterations: existingIterations,
                completedIterations: opts.completedIterations ?? [],
              },
            },
          ],
        },
      },
    })
    // 2. snapshotIterationAssignments
    .mockResolvedValueOnce({
      node: {
        items: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: assignments.map((a) => ({
            id: a.itemId,
            content: { __typename: "Issue", number: a.number },
            fieldValueByName: { title: a.title },
          })),
        },
      },
    })
    // 3. updateProjectV2Field
    .mockResolvedValueOnce(mutationResult);

  // 4..n restore mutations
  for (const _ of assignments) {
    mock.mockResolvedValueOnce({
      updateProjectV2ItemFieldValue: { projectV2Item: { id: "item" } },
    });
  }
  // n+1. verification read
  if (assignments.length > 0) mock.mockImplementationOnce(verifyReadEchoingWrites(mock));

  return mock as unknown as GraphQLFn;
}

/** Index of the updateProjectV2Field call within the mocked sequence. */
const MUTATION_CALL = 2;

describe("addIteration", () => {
  it("fetches existing iterations and appends the new one", async () => {
    const existing = [
      { id: "iter-1", title: "Sprint 1", startDate: "2026-01-01", duration: 7 },
    ];
    const gql = mockWithFieldConfig(existing, {
      updateProjectV2Field: {
        projectV2Field: {
          id: "field-abc",
          name: "Sprint",
          configuration: {
            iterations: [
              ...existing,
              { id: "iter-2", title: "Sprint 2", startDate: "2026-01-08", duration: 7 },
            ],
          },
        },
      },
    });

    await addIteration(gql, {
      projectId: "proj-xyz",
      fieldId: "field-abc",
      title: "Sprint 2",
      startDate: "2026-01-08",
      duration: 7,
    });

    const { variables } = captureCall(vi.mocked(gql), MUTATION_CALL);
    expect((variables.iterations as any[])).toHaveLength(2);
    expect((variables.iterations as any[])[0]).toEqual({
      title: "Sprint 1",
      startDate: "2026-01-01",
      duration: 7,
    });
    expect((variables.iterations as any[])[1]).toEqual({
      title: "Sprint 2",
      startDate: "2026-01-08",
      duration: 7,
    });
  });

  // Regression: the config query used to request `configuration { startDate }`, which does
  // not exist on ProjectV2IterationFieldConfiguration and made every call fail with
  // "Field 'startDate' doesn't exist on type 'ProjectV2IterationFieldConfiguration'".
  it("queries startDay, never startDate, on the field configuration", async () => {
    const gql = mockWithFieldConfig([], {
      updateProjectV2Field: {
        projectV2Field: {
          id: "field-abc",
          name: "Sprint",
          configuration: { iterations: [], completedIterations: [] },
        },
      },
    });

    await addIteration(gql, {
      projectId: "proj-xyz",
      fieldId: "field-abc",
      title: "Sprint 1",
      startDate: "2026-03-01",
      duration: 14,
    });

    const { query } = captureCall(vi.mocked(gql), 0);
    // Inspect only the direct children of `configuration`, i.e. everything before the
    // nested `iterations { ... }` selection (where startDate is legitimate).
    const configBlock = query.slice(
      query.indexOf("configuration {"),
      query.indexOf("iterations {"),
    );
    expect(configBlock).toContain("startDay");
    expect(configBlock).not.toContain("startDate");
  });

  // Regression: mocks accept any query string, so an undeclared GraphQL variable sails
  // through unit tests and only fails against the real API. Assert every $var used in a
  // query is also declared in its signature.
  it("declares every GraphQL variable it references", async () => {
    const gql = mockWithFieldConfig([], {
      updateProjectV2Field: {
        projectV2Field: {
          id: "field-abc",
          name: "Sprint",
          configuration: { iterations: [], completedIterations: [] },
        },
      },
    });

    await addIteration(gql, {
      projectId: "proj-xyz",
      fieldId: "field-abc",
      title: "Sprint 1",
      startDate: "2026-03-01",
      duration: 7,
    });

    for (const call of vi.mocked(gql).mock.calls) {
      const query = call[0] as string;
      const signature = query.slice(0, query.indexOf("{"));
      const declared = new Set(
        [...signature.matchAll(/\$(\w+)\s*:/g)].map((m) => m[1]),
      );
      const used = new Set([...query.matchAll(/\$(\w+)/g)].map((m) => m[1]));
      for (const name of used) {
        expect(
          declared.has(name),
          `$${name} is used but not declared in: ${signature.trim()}`,
        ).toBe(true);
      }
    }
  });

  it("carries completed iterations through so history is not dropped", async () => {
    const completed = [
      { id: "old-1", title: "Sprint 0", startDate: "2025-12-25", duration: 7 },
    ];
    const active = [
      { id: "iter-1", title: "Sprint 1", startDate: "2026-01-01", duration: 7 },
    ];
    const gql = mockWithFieldConfig(active, {
      updateProjectV2Field: {
        projectV2Field: {
          id: "field-abc",
          name: "Sprint",
          configuration: { iterations: active, completedIterations: completed },
        },
      },
    }, { completedIterations: completed });

    await addIteration(gql, {
      projectId: "proj-xyz",
      fieldId: "field-abc",
      title: "Sprint 2",
      startDate: "2026-01-08",
      duration: 7,
    });

    const { variables } = captureCall(vi.mocked(gql), MUTATION_CALL);
    const titles = (variables.iterations as any[]).map((i) => i.title);
    // Chronological: completed first, then active, then the new one.
    expect(titles).toEqual(["Sprint 0", "Sprint 1", "Sprint 2"]);
    // startDate is "the start date for the first iteration".
    expect(variables.startDate).toBe("2025-12-25");
    expect(variables.duration).toBe(7);
  });

  // Regression: updateProjectV2Field regenerates every iteration ID, detaching all item
  // values. Without a snapshot/restore pass, adding a sprint silently wipes the board.
  it("snapshots assignments and restores them against the new iteration ids", async () => {
    const active = [
      { id: "iter-1", title: "Sprint 1", startDate: "2026-01-01", duration: 7 },
    ];
    const gql = mockWithFieldConfig(active, {
      updateProjectV2Field: {
        projectV2Field: {
          id: "field-abc",
          name: "Sprint",
          configuration: {
            // Note the regenerated id — this is what GitHub actually does.
            iterations: [
              { id: "REGENERATED", title: "Sprint 1", startDate: "2026-01-01", duration: 7 },
              { id: "iter-new", title: "Sprint 2", startDate: "2026-01-08", duration: 7 },
            ],
            completedIterations: [],
          },
        },
      },
    }, { assignments: [{ itemId: "item-1", number: 42, title: "Sprint 1" }] });

    const result: any = await addIteration(gql, {
      projectId: "proj-xyz",
      fieldId: "field-abc",
      title: "Sprint 2",
      startDate: "2026-01-08",
      duration: 7,
    });

    expect(result.assignmentsRestored).toEqual({
      restored: 1,
      verified: 1,
      retried: 0,
      failed: [],
      byIteration: { "Sprint 1": 1 },
    });

    // The restore mutation runs after the field update and targets the NEW id.
    const { query, variables } = captureCall(vi.mocked(gql), MUTATION_CALL + 1);
    expect(query).toContain("updateProjectV2ItemFieldValue");
    expect(variables.itemId).toBe("item-1");
    expect(variables.iterationId).toBe("REGENERATED");

    // Then exactly one read verifies it, by item id and field name, and nothing follows.
    const verify = captureCall(vi.mocked(gql), MUTATION_CALL + 2);
    expect(verify.query).toContain("nodes(ids: $ids)");
    expect(verify.query).toContain("iterationId");
    expect(verify.variables).toEqual({ ids: ["item-1"], fieldName: "Sprint" });
    expect(vi.mocked(gql)).toHaveBeenCalledTimes(MUTATION_CALL + 3);
  });

  // Found in the live run: an archived item holding an iteration lost it for
  // good, because the snapshot left archived items out and GitHub rejects a
  // field update on an archived item.
  it("snapshots archived items and restores them by unarchiving for one write", async () => {
    const field = {
      updateProjectV2Field: {
        projectV2Field: {
          id: "field-abc",
          name: "Sprint",
          configuration: {
            iterations: [
              { id: "REGENERATED", title: "Sprint 1", startDate: "2026-01-01", duration: 7 },
              { id: "iter-new", title: "Sprint 2", startDate: "2026-01-08", duration: 7 },
            ],
            completedIterations: [],
          },
        },
      },
    };
    const gql = vi.fn()
      .mockResolvedValueOnce({
        node: {
          fields: {
            nodes: [
              {
                id: "field-abc",
                name: "Sprint",
                configuration: {
                  duration: 7,
                  startDay: 1,
                  iterations: [{ id: "iter-1", title: "Sprint 1", startDate: "2026-01-01", duration: 7 }],
                  completedIterations: [],
                },
              },
            ],
          },
        },
      })
      .mockResolvedValueOnce({
        node: {
          items: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: "item-archived",
                content: { __typename: "Issue", number: 7 },
                fieldValueByName: { title: "Sprint 1" },
              },
            ],
          },
        },
      })
      .mockResolvedValueOnce(field)
      .mockRejectedValueOnce(new Error("The item is archived and cannot be updated"))
      .mockResolvedValueOnce({ unarchiveProjectV2Item: { item: { id: "item-archived" } } })
      .mockResolvedValueOnce({ updateProjectV2ItemFieldValue: { projectV2Item: { id: "item-archived" } } })
      .mockResolvedValueOnce({ archiveProjectV2Item: { item: { id: "item-archived" } } });
    gql.mockImplementationOnce(verifyReadEchoingWrites(gql));

    const result: any = await addIteration(gql as unknown as GraphQLFn, {
      projectId: "proj-xyz",
      fieldId: "field-abc",
      title: "Sprint 2",
      startDate: "2026-01-08",
      duration: 7,
    });

    expect(captureCall(gql, 1).query).toContain("archivedStates: [ARCHIVED, NOT_ARCHIVED]");
    expect(result.assignmentsRestored).toEqual({
      restored: 1,
      verified: 1,
      retried: 0,
      failed: [],
      byIteration: { "Sprint 1": 1 },
      rearchived: 1,
    });
    expect(captureCall(gql, 7).query).toContain("nodes(ids: $ids)");
    expect(gql).toHaveBeenCalledTimes(8);
    const names = [3, 4, 5, 6].map((i) => /(\w+)\(input:/.exec(captureCall(gql, i).query)![1]);
    expect(names).toEqual([
      "updateProjectV2ItemFieldValue",
      "unarchiveProjectV2Item",
      "updateProjectV2ItemFieldValue",
      "archiveProjectV2Item",
    ]);
    expect(captureCall(gql, 6).variables).toEqual({ projectId: "proj-xyz", itemId: "item-archived" });
  });

  it("reports assignments it could not restore instead of failing silently", async () => {
    const active = [
      { id: "iter-1", title: "Sprint 1", startDate: "2026-01-01", duration: 7 },
    ];
    const gql = mockWithFieldConfig(active, {
      updateProjectV2Field: {
        projectV2Field: {
          id: "field-abc",
          name: "Sprint",
          // "Sprint 1" is gone, so its assignment cannot be remapped.
          configuration: {
            iterations: [
              { id: "iter-new", title: "Sprint 2", startDate: "2026-01-08", duration: 7 },
            ],
            completedIterations: [],
          },
        },
      },
    }, { assignments: [{ itemId: "item-1", number: 42, title: "Sprint 1" }] });

    const result: any = await addIteration(gql, {
      projectId: "proj-xyz",
      fieldId: "field-abc",
      title: "Sprint 2",
      startDate: "2026-01-08",
      duration: 7,
    });

    expect(result.assignmentsRestored.restored).toBe(0);
    expect(result.assignmentsRestored.failed).toHaveLength(1);
    expect(result.assignmentsRestored.failed[0].label).toBe("Issue #42");
    expect(result.assignmentsRestored.failed[0].reason).toBe(
      "The field has no iteration titled 'Sprint 1'",
    );
    // A failure names the file to replay.
    expect(result.assignmentsRestored.snapshotPath).toBe("/snap/fake-snapshot.json");
    // Nothing was written, so there is nothing to verify: no read after the mutation.
    expect(vi.mocked(gql)).toHaveBeenCalledTimes(MUTATION_CALL + 1);
  });

  it("throws when field is not found", async () => {
    const gql = vi.fn().mockResolvedValueOnce({
      node: {
        fields: {
          nodes: [
            {
              id: "other-field",
              name: "Sprint",
              configuration: {
                duration: 7,
                startDay: 1,
                iterations: [],
                completedIterations: [],
              },
            },
          ],
        },
      },
    }) as unknown as GraphQLFn;

    await expect(
      addIteration(gql, {
        projectId: "proj-xyz",
        fieldId: "field-missing",
        title: "Sprint 1",
        startDate: "2026-01-01",
        duration: 7,
      }),
    ).rejects.toThrow("Iteration field field-missing not found in project");
  });
});

describe("updateIteration", () => {
  it("updates only the specified fields on the target iteration", async () => {
    const existing = [
      { id: "iter-1", title: "Sprint 1", startDate: "2026-01-01", duration: 7 },
      { id: "iter-2", title: "Sprint 2", startDate: "2026-01-08", duration: 7 },
    ];
    const gql = mockWithFieldConfig(existing, {
      updateProjectV2Field: {
        projectV2Field: {
          id: "field-abc",
          name: "Sprint",
          configuration: { iterations: existing },
        },
      },
    });

    await updateIteration(gql, {
      projectId: "proj-xyz",
      fieldId: "field-abc",
      iterationId: "iter-2",
      title: "Sprint 2 (extended)",
      duration: 14,
    });

    const { variables } = captureCall(vi.mocked(gql), MUTATION_CALL);
    expect((variables.iterations as any[])).toHaveLength(2);
    // First iteration unchanged
    expect((variables.iterations as any[])[0]).toEqual({
      title: "Sprint 1",
      startDate: "2026-01-01",
      duration: 7,
    });
    // Second iteration updated
    expect((variables.iterations as any[])[1]).toEqual({
      title: "Sprint 2 (extended)",
      startDate: "2026-01-08",
      duration: 14,
    });
  });

  // Regression: `ProjectV2Iteration` has no `id` field, so including one is a query error.
  it("never sends an id inside the iterations payload", async () => {
    const existing = [
      { id: "iter-1", title: "Sprint 1", startDate: "2026-01-01", duration: 7 },
      { id: "iter-2", title: "Sprint 2", startDate: "2026-01-08", duration: 7 },
    ];
    const gql = mockWithFieldConfig(existing, {
      updateProjectV2Field: {
        projectV2Field: {
          id: "field-abc",
          name: "Sprint",
          configuration: { iterations: existing, completedIterations: [] },
        },
      },
    });

    await updateIteration(gql, {
      projectId: "proj-xyz",
      fieldId: "field-abc",
      iterationId: "iter-2",
      duration: 14,
    });

    const { variables } = captureCall(vi.mocked(gql), MUTATION_CALL);
    for (const iteration of variables.iterations as any[]) {
      expect(iteration).not.toHaveProperty("id");
      expect(Object.keys(iteration).sort()).toEqual(["duration", "startDate", "title"]);
    }
  });

  it("remaps assignments when the target iteration is renamed", async () => {
    const existing = [
      { id: "iter-1", title: "Sprint 1", startDate: "2026-01-01", duration: 7 },
    ];
    const gql = mockWithFieldConfig(existing, {
      updateProjectV2Field: {
        projectV2Field: {
          id: "field-abc",
          name: "Sprint",
          configuration: {
            iterations: [
              { id: "NEW-ID", title: "Renamed", startDate: "2026-01-01", duration: 7 },
            ],
            completedIterations: [],
          },
        },
      },
    }, { assignments: [{ itemId: "item-1", number: 7, title: "Sprint 1" }] });

    const result: any = await updateIteration(gql, {
      projectId: "proj-xyz",
      fieldId: "field-abc",
      iterationId: "iter-1",
      title: "Renamed",
    });

    // Snapshot said "Sprint 1"; the iteration is now "Renamed". Restore must follow it.
    expect(result.assignmentsRestored).toEqual({
      restored: 1,
      verified: 1,
      retried: 0,
      failed: [],
      byIteration: { Renamed: 1 },
    });
    const { variables } = captureCall(vi.mocked(gql), MUTATION_CALL + 1);
    expect(variables.iterationId).toBe("NEW-ID");
  });

  it("throws when iteration is not found", async () => {
    const gql = mockWithFieldConfig(
      [{ id: "iter-1", title: "Sprint 1", startDate: "2026-01-01", duration: 7 }],
      {},
    );

    await expect(
      updateIteration(gql, {
        projectId: "proj-xyz",
        fieldId: "field-abc",
        iterationId: "iter-missing",
        title: "Nope",
      }),
    ).rejects.toThrow("Iteration iter-missing not found in field");
  });

  it("keeps original values when optional fields are omitted", async () => {
    const existing = [
      { id: "iter-1", title: "Sprint 1", startDate: "2026-01-01", duration: 7 },
    ];
    const gql = mockWithFieldConfig(existing, {
      updateProjectV2Field: {
        projectV2Field: {
          id: "field-abc",
          name: "Sprint",
          configuration: { iterations: existing, completedIterations: [] },
        },
      },
    });

    await updateIteration(gql, {
      projectId: "proj-xyz",
      fieldId: "field-abc",
      iterationId: "iter-1",
      title: "Sprint 1 renamed",
      // startDate and duration omitted
    });

    const { variables } = captureCall(vi.mocked(gql), MUTATION_CALL);
    expect((variables.iterations as any[])[0]).toEqual({
      title: "Sprint 1 renamed",
      startDate: "2026-01-01",
      duration: 7,
    });
  });
});

describe("countByIteration", () => {
  it("tallies assignments by iteration title", () => {
    expect(
      countByIteration([
        { itemId: "a", label: "Issue #1", iterationTitle: "Sprint 1" },
        { itemId: "b", label: "Issue #2", iterationTitle: "Sprint 1" },
        { itemId: "c", label: "Issue #3", iterationTitle: "Sprint 2" },
      ]),
    ).toEqual({ "Sprint 1": 2, "Sprint 2": 1 });
  });

  it("returns an empty tally for an empty snapshot", () => {
    expect(countByIteration([])).toEqual({});
  });
});

describe("dryRun", () => {
  const EXISTING = [
    { id: "iter-1", title: "Sprint 1", startDate: "2026-01-01", duration: 7 },
    { id: "iter-2", title: "Sprint 2", startDate: "2026-01-08", duration: 7 },
  ];

  it("add_iteration reports before/after without mutating anything", async () => {
    const gql = mockWithFieldConfig(EXISTING, {}, {
      assignments: [
        { itemId: "item-1", number: 1, title: "Sprint 1" },
        { itemId: "item-2", number: 2, title: "Sprint 1" },
        { itemId: "item-3", number: 3, title: "Sprint 2" },
      ],
    });

    const report: any = await addIteration(gql, {
      projectId: "proj-xyz",
      fieldId: "field-abc",
      title: "Sprint 3",
      startDate: "2026-01-15",
      duration: 7,
      dryRun: true,
    });

    expect(report.dryRun).toBe(true);
    expect(report.operation).toBe("add_iteration");
    expect(report.fieldName).toBe("Sprint");

    // Only the two read queries ran — no updateProjectV2Field, no restores.
    const queries = vi.mocked(gql).mock.calls.map((c) => c[0] as string);
    expect(queries).toHaveLength(2);
    expect(queries.some((q) => q.includes("updateProjectV2Field"))).toBe(false);

    // And nothing was written to disk: a dry run has no window to recover from.
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it("reports the iterations as they are and as they would be", async () => {
    const gql = mockWithFieldConfig(EXISTING, {});

    const report: any = await addIteration(gql, {
      projectId: "proj-xyz",
      fieldId: "field-abc",
      title: "Sprint 3",
      startDate: "2026-01-15",
      duration: 7,
      dryRun: true,
    });

    // Before: ids included, since those are what the caller sees today.
    expect(report.iterationsBefore.map((i: any) => [i.id, i.title])).toEqual([
      ["iter-1", "Sprint 1"],
      ["iter-2", "Sprint 2"],
    ]);
    // After: no ids — every one is regenerated, so promising them would be a lie.
    expect(report.iterationsAfter).toHaveLength(3);
    expect(report.iterationsAfter[2]).toEqual({
      title: "Sprint 3",
      startDate: "2026-01-15",
      duration: 7,
    });
    expect(report.iterationsAfter.every((i: any) => !("id" in i))).toBe(true);
  });

  it("breaks the assignment count down per iteration, not just a total", async () => {
    const gql = mockWithFieldConfig(EXISTING, {}, {
      assignments: [
        { itemId: "item-1", number: 1, title: "Sprint 1" },
        { itemId: "item-2", number: 2, title: "Sprint 1" },
        { itemId: "item-3", number: 3, title: "Sprint 2" },
      ],
    });

    const report: any = await addIteration(gql, {
      projectId: "proj-xyz",
      fieldId: "field-abc",
      title: "Sprint 3",
      startDate: "2026-01-15",
      duration: 7,
      dryRun: true,
    });

    expect(report.assignments).toEqual({
      total: 3,
      byIteration: { "Sprint 1": 2, "Sprint 2": 1 },
    });
  });

  it("add_iteration reports no rename", async () => {
    const gql = mockWithFieldConfig(EXISTING, {});
    const report: any = await addIteration(gql, {
      projectId: "proj-xyz",
      fieldId: "field-abc",
      title: "Sprint 3",
      startDate: "2026-01-15",
      duration: 7,
      dryRun: true,
    });
    expect(report.rename).toBeNull();
  });

  it("surfaces a detected rename and how many assignments it remaps", async () => {
    const gql = mockWithFieldConfig(EXISTING, {}, {
      assignments: [
        { itemId: "item-1", number: 1, title: "Sprint 1" },
        { itemId: "item-2", number: 2, title: "Sprint 1" },
        { itemId: "item-3", number: 3, title: "Sprint 2" },
      ],
    });

    const report: any = await updateIteration(gql, {
      projectId: "proj-xyz",
      fieldId: "field-abc",
      iterationId: "iter-1",
      title: "Phase 7: B",
      dryRun: true,
    });

    expect(report.rename).toEqual({
      from: "Sprint 1",
      to: "Phase 7: B",
      assignmentsRemapped: 2,
    });
    // Counts are keyed by the titles the restore will actually use.
    expect(report.assignments.byIteration).toEqual({
      "Phase 7: B": 2,
      "Sprint 2": 1,
    });
    expect(vi.mocked(gql).mock.calls).toHaveLength(2);
  });

  it("reports null rename when the title is unchanged", async () => {
    const gql = mockWithFieldConfig(EXISTING, {});
    const report: any = await updateIteration(gql, {
      projectId: "proj-xyz",
      fieldId: "field-abc",
      iterationId: "iter-1",
      title: "Sprint 1",
      duration: 14,
      dryRun: true,
    });
    expect(report.rename).toBeNull();
  });
});

describe("duplicate iteration titles", () => {
  const EXISTING = [
    { id: "iter-1", title: "Sprint 1", startDate: "2026-01-01", duration: 7 },
    { id: "iter-2", title: "Sprint 2", startDate: "2026-01-08", duration: 7 },
  ];

  it("refuses to add an iteration whose title already exists", async () => {
    const gql = mockWithFieldConfig(EXISTING, {});

    await expect(
      addIteration(gql, {
        projectId: "proj-xyz",
        fieldId: "field-abc",
        title: "Sprint 2",
        startDate: "2026-01-15",
        duration: 7,
      }),
    ).rejects.toThrow(/titles must be unique/i);

    // Rejected on the config read alone — no snapshot query, no mutation.
    expect(vi.mocked(gql).mock.calls).toHaveLength(1);
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it("refuses a rename that collides with a sibling iteration", async () => {
    const gql = mockWithFieldConfig(EXISTING, {});

    await expect(
      updateIteration(gql, {
        projectId: "proj-xyz",
        fieldId: "field-abc",
        iterationId: "iter-1",
        title: "Sprint 2",
      }),
    ).rejects.toThrow(/titles must be unique/i);

    expect(vi.mocked(gql).mock.calls).toHaveLength(1);
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it("names the offending title so the caller knows what to rename", async () => {
    const gql = mockWithFieldConfig(EXISTING, {});
    await expect(
      addIteration(gql, {
        projectId: "proj-xyz",
        fieldId: "field-abc",
        title: "Sprint 2",
        startDate: "2026-01-15",
        duration: 7,
      }),
    ).rejects.toThrow(/'Sprint 2'/);
  });

  it("blocks a dry run too, rather than reporting a call that cannot succeed", async () => {
    const gql = mockWithFieldConfig(EXISTING, {});
    await expect(
      addIteration(gql, {
        projectId: "proj-xyz",
        fieldId: "field-abc",
        title: "Sprint 2",
        startDate: "2026-01-15",
        duration: 7,
        dryRun: true,
      }),
    ).rejects.toThrow(/titles must be unique/i);
  });
});

describe("snapshot persistence", () => {
  const EXISTING = [
    { id: "iter-1", title: "Sprint 1", startDate: "2026-01-01", duration: 7 },
  ];

  const MUTATION_RESULT = {
    updateProjectV2Field: {
      projectV2Field: {
        id: "field-abc",
        name: "Sprint",
        configuration: {
          iterations: [
            { id: "REGENERATED", title: "Sprint 1", startDate: "2026-01-01", duration: 7 },
            { id: "iter-new", title: "Sprint 2", startDate: "2026-01-08", duration: 7 },
          ],
          completedIterations: [],
        },
      },
    },
  };

  it("writes the snapshot BEFORE the destructive mutation", async () => {
    const gql = mockWithFieldConfig(EXISTING, MUTATION_RESULT, {
      assignments: [{ itemId: "item-1", number: 42, title: "Sprint 1" }],
    });

    // Capture how far the GraphQL sequence had got when the file was written.
    let gqlCallsAtWrite = -1;
    mockWrite.mockImplementation(() => {
      gqlCallsAtWrite = vi.mocked(gql).mock.calls.length;
      return "/snap/fake-snapshot.json";
    });

    await addIteration(gql, {
      projectId: "proj-xyz",
      fieldId: "field-abc",
      title: "Sprint 2",
      startDate: "2026-01-08",
      duration: 7,
    });

    // 2 = config read + snapshot read. The mutation is call 3, so the file
    // exists before anything is detached — the whole point of #32.
    expect(gqlCallsAtWrite).toBe(2);
  });

  it("returns the snapshot path so a failed restore is recoverable", async () => {
    const gql = mockWithFieldConfig(EXISTING, MUTATION_RESULT, {
      assignments: [{ itemId: "item-1", number: 42, title: "Sprint 1" }],
    });

    const result: any = await addIteration(gql, {
      projectId: "proj-xyz",
      fieldId: "field-abc",
      title: "Sprint 2",
      startDate: "2026-01-08",
      duration: 7,
    });

    expect(result.snapshotPath).toBe("/snap/fake-snapshot.json");
  });

  it("records the pre-mutation iterations and assignments in the snapshot", async () => {
    const gql = mockWithFieldConfig(EXISTING, MUTATION_RESULT, {
      assignments: [{ itemId: "item-1", number: 42, title: "Sprint 1" }],
    });

    await addIteration(gql, {
      projectId: "proj-xyz",
      fieldId: "field-abc",
      title: "Sprint 2",
      startDate: "2026-01-08",
      duration: 7,
    });

    const payload = mockWrite.mock.calls[0][0];
    expect(payload.operation).toBe("add_iteration");
    expect(payload.projectId).toBe("proj-xyz");
    expect(payload.fieldId).toBe("field-abc");
    expect(payload.fieldName).toBe("Sprint");
    // Ids kept: recovering by hand needs to know what was there.
    expect(payload.iterationsBefore).toEqual(EXISTING);
    expect(payload.assignments).toEqual([
      { itemId: "item-1", label: "Issue #42", iterationTitle: "Sprint 1" },
    ]);
  });

  it("stores the REMAPPED assignments for a rename, so the file replays standalone", async () => {
    const renameResult = {
      updateProjectV2Field: {
        projectV2Field: {
          id: "field-abc",
          name: "Sprint",
          configuration: {
            iterations: [
              { id: "NEW-ID", title: "Renamed", startDate: "2026-01-01", duration: 7 },
            ],
            completedIterations: [],
          },
        },
      },
    };
    const gql = mockWithFieldConfig(EXISTING, renameResult, {
      assignments: [{ itemId: "item-1", number: 42, title: "Sprint 1" }],
    });

    await updateIteration(gql, {
      projectId: "proj-xyz",
      fieldId: "field-abc",
      iterationId: "iter-1",
      title: "Renamed",
    });

    const payload = mockWrite.mock.calls[0][0];
    expect(payload.operation).toBe("update_iteration");
    // "Sprint 1" would no longer resolve — the file holds the post-rename title.
    expect(payload.assignments[0].iterationTitle).toBe("Renamed");
  });

  it("does not mutate when the snapshot cannot be written", async () => {
    const gql = mockWithFieldConfig(EXISTING, MUTATION_RESULT, {
      assignments: [{ itemId: "item-1", number: 42, title: "Sprint 1" }],
    });
    mockWrite.mockImplementation(() => {
      throw new Error("EROFS: read-only file system");
    });

    await expect(
      addIteration(gql, {
        projectId: "proj-xyz",
        fieldId: "field-abc",
        title: "Sprint 2",
        startDate: "2026-01-08",
        duration: 7,
      }),
    ).rejects.toThrow(/read-only file system/);

    // Failing closed: no updateProjectV2Field ran, so nothing was detached.
    const queries = vi.mocked(gql).mock.calls.map((c) => c[0] as string);
    expect(queries.some((q) => q.includes("updateProjectV2Field"))).toBe(false);
  });
});

// A live run once reported `restored: 3, failed: []` while one item's iteration
// was missing afterwards. Every write had been accepted, so the restore now
// reads the values back and writes again what is not there.
describe("restore verification", () => {
  const EXISTING = [
    { id: "iter-1", title: "Sprint 1", startDate: "2026-01-01", duration: 7 },
  ];
  const MUTATION_RESULT = {
    updateProjectV2Field: {
      projectV2Field: {
        id: "field-abc",
        name: "Sprint",
        configuration: {
          iterations: [
            { id: "REGENERATED", title: "Sprint 1", startDate: "2026-01-01", duration: 7 },
            { id: "iter-new", title: "Sprint 2", startDate: "2026-01-08", duration: 7 },
          ],
          completedIterations: [],
        },
      },
    },
  };
  const ASSIGNMENTS = [
    { itemId: "item-1", number: 41, title: "Sprint 1" },
    { itemId: "item-2", number: 42, title: "Sprint 1" },
    { itemId: "item-3", number: 43, title: "Sprint 1" },
  ];
  const ADD = {
    projectId: "proj-xyz",
    fieldId: "field-abc",
    title: "Sprint 2",
    startDate: "2026-01-08",
    duration: 7,
  };

  /** Config, snapshot, field update, three writes: everything up to the first verifying read. */
  function untilFirstVerify() {
    const mock = vi.fn()
      .mockResolvedValueOnce({
        node: {
          fields: {
            nodes: [
              {
                id: "field-abc",
                name: "Sprint",
                configuration: { duration: 7, startDay: 1, iterations: EXISTING, completedIterations: [] },
              },
            ],
          },
        },
      })
      .mockResolvedValueOnce({
        node: {
          items: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: ASSIGNMENTS.map((a) => ({
              id: a.itemId,
              content: { __typename: "Issue", number: a.number },
              fieldValueByName: { title: a.title },
            })),
          },
        },
      })
      .mockResolvedValueOnce(MUTATION_RESULT)
      .mockResolvedValueOnce(SET_VALUE_OK)
      .mockResolvedValueOnce(SET_VALUE_OK)
      .mockResolvedValueOnce(SET_VALUE_OK);
    return mock;
  }
  const kinds = (mock: ReturnType<typeof vi.fn>, from: number) =>
    mock.mock.calls.slice(from).map(([query, vars]: any) =>
      query.includes("nodes(ids: $ids)")
        ? `verify ${vars.ids.join(",")}`
        : `write ${vars.itemId}`,
    );

  it("costs one read and no retry when every value is in place first time", async () => {
    const gql = untilFirstVerify();
    gql.mockImplementationOnce(verifyReadEchoingWrites(gql));
    restoreVerification.delayMs = 60_000; // would time the test out if it slept

    const result: any = await addIteration(gql as unknown as GraphQLFn, ADD);

    expect(result.assignmentsRestored).toEqual({
      restored: 3,
      verified: 3,
      retried: 0,
      failed: [],
      byIteration: { "Sprint 1": 3 },
    });
    expect(kinds(gql, 6)).toEqual(["verify item-1,item-2,item-3"]);
  });

  it("writes again an item whose value is missing, and reports it as retried", async () => {
    const gql = untilFirstVerify();
    gql
      // First check: item-2 is not there although its write was accepted.
      .mockImplementationOnce(verifyReadEchoingWrites(gql, ["item-2"]))
      .mockResolvedValueOnce(SET_VALUE_OK)
      .mockImplementationOnce(verifyReadEchoingWrites(gql));

    const result: any = await addIteration(gql as unknown as GraphQLFn, ADD);

    expect(kinds(gql, 6)).toEqual([
      "verify item-1,item-2,item-3",
      "write item-2",
      // Only the item that was missing is read again.
      "verify item-2",
    ]);
    expect(captureCall(gql, 7).variables).toMatchObject({ itemId: "item-2", iterationId: "REGENERATED" });
    expect(result.assignmentsRestored).toEqual({
      restored: 3,
      verified: 3,
      retried: 1,
      failed: [],
      byIteration: { "Sprint 1": 3 },
    });
  });

  it("waits before a retry", async () => {
    const gql = untilFirstVerify();
    gql
      .mockImplementationOnce(verifyReadEchoingWrites(gql, ["item-2"]))
      .mockResolvedValueOnce(SET_VALUE_OK)
      .mockImplementationOnce(verifyReadEchoingWrites(gql));
    restoreVerification.delayMs = 40;

    const started = Date.now();
    await addIteration(gql as unknown as GraphQLFn, ADD);
    expect(Date.now() - started).toBeGreaterThanOrEqual(35);
  });

  it("lists an item still missing after the retries under failed, with the reason and the snapshot", async () => {
    const gql = untilFirstVerify();
    gql
      .mockImplementationOnce(verifyReadEchoingWrites(gql, ["item-2"]))
      .mockResolvedValueOnce(SET_VALUE_OK)
      .mockImplementationOnce(verifyReadEchoingWrites(gql, ["item-2"]))
      .mockResolvedValueOnce(SET_VALUE_OK)
      .mockImplementationOnce(verifyReadEchoingWrites(gql, ["item-2"]));

    const result: any = await addIteration(gql as unknown as GraphQLFn, ADD);

    // Bounded: two retries, then it stops.
    expect(kinds(gql, 6)).toEqual([
      "verify item-1,item-2,item-3",
      "write item-2",
      "verify item-2",
      "write item-2",
      "verify item-2",
    ]);
    expect(result.assignmentsRestored).toEqual({
      restored: 2,
      verified: 2,
      retried: 1,
      failed: [
        {
          itemId: "item-2",
          label: "Issue #42",
          iterationTitle: "Sprint 1",
          reason:
            "The value is not on the item after 2 retries (every write was accepted by the API). " +
            "Run restore_iteration_snapshot with /snap/fake-snapshot.json",
        },
      ],
      byIteration: { "Sprint 1": 2 },
      snapshotPath: "/snap/fake-snapshot.json",
    });
    expect(result.snapshotPath).toBe("/snap/fake-snapshot.json");
  });

  it("treats an item on another iteration as missing", async () => {
    const gql = untilFirstVerify();
    gql
      .mockResolvedValueOnce({
        nodes: [
          { id: "item-1", fieldValueByName: { iterationId: "REGENERATED" } },
          { id: "item-2", fieldValueByName: { iterationId: "iter-new" } },
          { id: "item-3", fieldValueByName: { iterationId: "REGENERATED" } },
        ],
      })
      .mockResolvedValueOnce(SET_VALUE_OK)
      .mockImplementationOnce(verifyReadEchoingWrites(gql));

    const result: any = await addIteration(gql as unknown as GraphQLFn, ADD);
    expect(result.assignmentsRestored).toMatchObject({ restored: 3, verified: 3, retried: 1, failed: [] });
  });

  it("says so when the verifying read fails, instead of claiming the values are verified", async () => {
    const gql = untilFirstVerify();
    gql.mockRejectedValueOnce(new Error("502 Bad Gateway"));

    const result: any = await addIteration(gql as unknown as GraphQLFn, ADD);

    expect(result.assignmentsRestored).toEqual({
      restored: 3,
      verified: 0,
      retried: 0,
      failed: [],
      byIteration: { "Sprint 1": 3 },
      unverified: 3,
      verificationError: "502 Bad Gateway",
      snapshotPath: "/snap/fake-snapshot.json",
    });
  });

  it("keeps the reason of a write the API refused, and does not retry it", async () => {
    const gql = vi.fn()
      .mockImplementationOnce(untilFirstVerify())
      .mockImplementationOnce(() => Promise.resolve({
        node: {
          items: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{ id: "item-1", content: { __typename: "Issue", number: 41 }, fieldValueByName: { title: "Sprint 1" } }],
          },
        },
      }))
      .mockResolvedValueOnce(MUTATION_RESULT)
      .mockRejectedValueOnce(new Error("Resource not accessible"));

    const result: any = await addIteration(gql as unknown as GraphQLFn, ADD);
    expect(result.assignmentsRestored).toMatchObject({
      restored: 0,
      verified: 0,
      failed: [{ itemId: "item-1", reason: "Resource not accessible" }],
      snapshotPath: "/snap/fake-snapshot.json",
    });
    expect(gql).toHaveBeenCalledTimes(4);
  });

  it("retries an archived item through unarchive, set, archive again", async () => {
    const archived = new Error("The item is archived and cannot be updated");
    const gql = vi.fn()
      .mockImplementationOnce(untilFirstVerify())
      .mockResolvedValueOnce({
        node: {
          items: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{ id: "item-1", content: { __typename: "Issue", number: 41 }, fieldValueByName: { title: "Sprint 1" } }],
          },
        },
      })
      .mockResolvedValueOnce(MUTATION_RESULT)
      // first write
      .mockRejectedValueOnce(archived)
      .mockResolvedValueOnce({ unarchiveProjectV2Item: { item: { id: "item-1" } } })
      .mockResolvedValueOnce(SET_VALUE_OK)
      .mockResolvedValueOnce({ archiveProjectV2Item: { item: { id: "item-1" } } })
      // first check: not there
      .mockResolvedValueOnce({ nodes: [{ id: "item-1", fieldValueByName: null }] })
      // retry
      .mockRejectedValueOnce(archived)
      .mockResolvedValueOnce({ unarchiveProjectV2Item: { item: { id: "item-1" } } })
      .mockResolvedValueOnce(SET_VALUE_OK)
      .mockResolvedValueOnce({ archiveProjectV2Item: { item: { id: "item-1" } } })
      .mockResolvedValueOnce({ nodes: [{ id: "item-1", fieldValueByName: { iterationId: "REGENERATED" } }] });

    const result: any = await addIteration(gql as unknown as GraphQLFn, ADD);

    expect(result.assignmentsRestored).toEqual({
      restored: 1,
      verified: 1,
      retried: 1,
      failed: [],
      byIteration: { "Sprint 1": 1 },
      // One item, however many times it was taken out of the archive.
      rearchived: 1,
    });
    const names = gql.mock.calls.slice(8, 12).map(([q]: any) => /(\w+)\(input:/.exec(q)![1]);
    expect(names).toEqual([
      "updateProjectV2ItemFieldValue",
      "unarchiveProjectV2Item",
      "updateProjectV2ItemFieldValue",
      "archiveProjectV2Item",
    ]);
    expect(gql).toHaveBeenCalledTimes(13);
  });

  it("verifies a snapshot replay the same way", async () => {
    mockRead.mockReturnValue({
      version: 1,
      createdAt: "2026-08-28T12:00:00.000Z",
      operation: "add_iteration",
      projectId: "proj-xyz",
      fieldId: "field-abc",
      fieldName: "Old name",
      iterationsBefore: [],
      assignments: [
        { itemId: "item-1", label: "Issue #41", iterationTitle: "Sprint 1" },
        { itemId: "item-2", label: "Issue #42", iterationTitle: "Sprint 1" },
      ],
    });
    const gql = vi.fn()
      .mockResolvedValueOnce({
        node: {
          fields: {
            nodes: [
              {
                id: "field-abc",
                name: "Sprint",
                configuration: {
                  duration: 7,
                  startDay: 1,
                  iterations: [{ id: "fresh-1", title: "Sprint 1", startDate: "2026-01-01", duration: 7 }],
                  completedIterations: [],
                },
              },
            ],
          },
        },
      })
      .mockResolvedValueOnce(SET_VALUE_OK)
      .mockResolvedValueOnce(SET_VALUE_OK);
    gql
      .mockImplementationOnce(verifyReadEchoingWrites(gql, ["item-1"]))
      .mockResolvedValueOnce(SET_VALUE_OK)
      .mockImplementationOnce(verifyReadEchoingWrites(gql, ["item-1"]))
      .mockResolvedValueOnce(SET_VALUE_OK)
      .mockImplementationOnce(verifyReadEchoingWrites(gql, ["item-1"]));

    const result: any = await restoreIterationSnapshot(gql as unknown as GraphQLFn, "/snap/s.json");

    // The read uses the field's current name, not the one in the snapshot.
    expect(captureCall(gql, 3).variables).toEqual({ ids: ["item-1", "item-2"], fieldName: "Sprint" });
    expect(result.assignmentsRestored).toMatchObject({
      restored: 1,
      verified: 1,
      retried: 1,
      byIteration: { "Sprint 1": 1 },
      snapshotPath: "/snap/s.json",
    });
    expect(result.assignmentsRestored.failed).toHaveLength(1);
    expect(result.assignmentsRestored.failed[0]).toMatchObject({ itemId: "item-1", label: "Issue #41" });
    expect(result.assignmentsRestored.failed[0].reason).toContain("restore_iteration_snapshot with /snap/s.json");
  });
});

describe("restoreIterationSnapshot", () => {
  const SNAPSHOT = {
    version: 1,
    createdAt: "2026-08-28T12:00:00.000Z",
    operation: "add_iteration" as const,
    projectId: "proj-xyz",
    fieldId: "field-abc",
    fieldName: "Sprint",
    iterationsBefore: [
      { id: "iter-old", title: "Sprint 1", startDate: "2026-01-01", duration: 7 },
    ],
    assignments: [
      { itemId: "item-1", label: "Issue #42", iterationTitle: "Sprint 1" },
      { itemId: "item-2", label: "Issue #43", iterationTitle: "Sprint 2" },
    ],
  };

  /** Config read, one restore mutation per assignment, then the verifying read. */
  function mockForReplay() {
    const mock = vi.fn().mockResolvedValueOnce({
      node: {
        fields: {
          nodes: [
            {
              id: "field-abc",
              name: "Sprint",
              configuration: {
                duration: 7,
                startDay: 1,
                iterations: [
                  { id: "fresh-1", title: "Sprint 1", startDate: "2026-01-01", duration: 7 },
                  { id: "fresh-2", title: "Sprint 2", startDate: "2026-01-08", duration: 7 },
                ],
                completedIterations: [],
              },
            },
          ],
        },
      },
    });
    for (let i = 0; i < SNAPSHOT.assignments.length; i++) {
      mock.mockResolvedValueOnce({
        updateProjectV2ItemFieldValue: { projectV2Item: { id: "item" } },
      });
    }
    mock.mockImplementationOnce(verifyReadEchoingWrites(mock));
    return mock as unknown as GraphQLFn;
  }

  it("replays the snapshot against the field's current iteration ids", async () => {
    mockRead.mockReturnValue(SNAPSHOT);
    const gql = mockForReplay();

    const result: any = await restoreIterationSnapshot(gql, "/snap/s.json");

    expect(mockRead).toHaveBeenCalledWith("/snap/s.json");
    expect(result.assignmentsRestored.restored).toBe(2);
    expect(result.assignmentsRestored.verified).toBe(2);
    expect(result.assignmentsRestored.retried).toBe(0);
    expect(result.assignmentsRestored.failed).toEqual([]);
    expect(vi.mocked(gql)).toHaveBeenCalledTimes(4);
    expect(captureCall(vi.mocked(gql), 3).variables).toEqual({
      ids: ["item-1", "item-2"],
      fieldName: "Sprint",
    });

    // The ids come from the fresh read, not from the (stale) snapshot.
    const restores = vi.mocked(gql).mock.calls.slice(1, 3);
    expect(restores.map((c) => (c[1] as any).iterationId)).toEqual([
      "fresh-1",
      "fresh-2",
    ]);
  });

  it("reports where the assignments landed, per iteration", async () => {
    mockRead.mockReturnValue(SNAPSHOT);
    const result: any = await restoreIterationSnapshot(mockForReplay(), "/snap/s.json");

    expect(result.assignmentsRestored.byIteration).toEqual({
      "Sprint 1": 1,
      "Sprint 2": 1,
    });
    // Snapshot total vs. restored total is the diff that verifies the replay.
    expect(result.assignmentsInSnapshot).toBe(2);
  });

  it("carries the snapshot's provenance into the result", async () => {
    mockRead.mockReturnValue(SNAPSHOT);
    const result: any = await restoreIterationSnapshot(mockForReplay(), "/snap/s.json");

    expect(result.snapshotPath).toBe("/snap/s.json");
    expect(result.operation).toBe("add_iteration");
    expect(result.createdAt).toBe("2026-08-28T12:00:00.000Z");
    expect(result.fieldName).toBe("Sprint");
  });

  it("reports entries whose iteration no longer exists instead of failing the replay", async () => {
    mockRead.mockReturnValue({
      ...SNAPSHOT,
      assignments: [
        { itemId: "item-1", label: "Issue #42", iterationTitle: "Deleted Sprint" },
      ],
    });
    const gql = vi.fn().mockResolvedValueOnce({
      node: {
        fields: {
          nodes: [
            {
              id: "field-abc",
              name: "Sprint",
              configuration: {
                duration: 7,
                startDay: 1,
                iterations: [
                  { id: "fresh-1", title: "Sprint 1", startDate: "2026-01-01", duration: 7 },
                ],
                completedIterations: [],
              },
            },
          ],
        },
      },
    }) as unknown as GraphQLFn;

    const result: any = await restoreIterationSnapshot(gql, "/snap/s.json");
    expect(result.assignmentsRestored.restored).toBe(0);
    expect(result.assignmentsRestored.failed).toHaveLength(1);
    expect(result.assignmentsRestored.failed[0].label).toBe("Issue #42");
  });

  it("propagates a read failure rather than reporting a successful no-op", async () => {
    mockRead.mockImplementation(() => {
      throw new Error("Cannot read iteration snapshot /snap/gone.json: ENOENT");
    });
    await expect(
      restoreIterationSnapshot(vi.fn() as unknown as GraphQLFn, "/snap/gone.json"),
    ).rejects.toThrow(/ENOENT/);
  });
});
