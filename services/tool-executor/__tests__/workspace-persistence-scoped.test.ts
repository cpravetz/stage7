/**
 * Regression: a mutation on one workspace must persist only that workspace.
 *
 * `saveWorkspaces` used to loop over every workspace and revision document in
 * memory on each `persist()`. With thousands of accumulated workspaces a single
 * scheduled trigger rewrote the whole set to MongoDB, producing ~12 unindexed
 * writes/second against `stage7.documents` and a COLLSCAN per write.
 */

describe("AssistantWorkspaceManager scoped persistence", () => {
  const originalArtifactsUrl = process.env.ARTIFACTS_URL;
  let getCalls: string[];
  let writes: string[];
  let stored: Map<string, Record<string, unknown>>;
  let manager: InstanceType<
    typeof import("../src/services/AssistantWorkspaceManager").AssistantWorkspaceManager
  >;

  function response(status: number, body?: unknown): Response {
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => (body === undefined ? "" : JSON.stringify(body)),
    } as Response;
  }

  beforeEach(() => {
    process.env.ARTIFACTS_URL = "http://artifacts.test";
    jest.resetModules();
    getCalls = [];
    writes = [];
    stored = new Map();
    jest.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method || "GET";
      if (url.pathname.endsWith("/documents/search") && method === "POST") {
        return response(200, { documents: [] });
      }
      if (
        (url.pathname === "/api/artifacts/documents" ||
          url.pathname === "/api/artifacts/documents/") &&
        method === "POST"
      ) {
        const body = JSON.parse(String(init?.body)) as {
          id: string;
          collection: string;
          data: unknown;
        };
        writes.push(`POST ${body.collection}:${body.id}`);
        const document = {
          ...body,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        stored.set(body.id, document);
        return response(201, document);
      }
      const id = decodeURIComponent(url.pathname.split("/").pop()!);
      if (method === "GET") {
        getCalls.push(id);
        return stored.has(id) ? response(200, stored.get(id)) : response(404);
      }
      if (method === "PUT") {
        const existing = stored.get(id);
        if (!existing) return response(404);
        const body = JSON.parse(String(init?.body)) as { data: unknown };
        writes.push(`PUT ${id}`);
        const document = {
          ...existing,
          data: body.data,
          updatedAt: new Date(),
        };
        stored.set(id, document);
        return response(200, document);
      }
      return response(404);
    });
    const { AssistantWorkspaceManager } = require("../src/services/AssistantWorkspaceManager") as typeof import("../src/services/AssistantWorkspaceManager"); // eslint-disable-line @typescript-eslint/no-require-imports
    manager = new AssistantWorkspaceManager();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalArtifactsUrl === undefined) delete process.env.ARTIFACTS_URL;
    else process.env.ARTIFACTS_URL = originalArtifactsUrl;
  });

  it("writing one workspace does not rewrite unrelated workspaces", async () => {
    const target = manager.createWorkspace("Support", "ticket / customer");
    const other = manager.createWorkspace("Sports", "game / matchup");
    await new Promise((resolve) => setTimeout(resolve, 50));
    writes.length = 0;
    getCalls.length = 0;

    manager.setNextActions(target.workspaceId, ["Review ticket"]);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const touchedIds = writes.map((w) => w.replace(/^(POST|PUT) /, ""));
    // Writes go through PUT with the bare document id (the document already
    // exists from the create); accept either the bare id or collection:id.
    const is = (id: string, coll: string, docId: string) =>
      id === docId || id === `${coll}:${docId}`;
    expect(touchedIds.some((t) => is(t, "assistant-workspaces", target.workspaceId))).toBe(true);
    expect(
      touchedIds.some((t) => is(t, "assistant-workspace-revisions", `revisions-${target.workspaceId}`)),
    ).toBe(true);
    expect(touchedIds.some((t) => is(t, "assistant-workspaces", other.workspaceId))).toBe(false);
    expect(
      touchedIds.some((t) => is(t, "assistant-workspace-revisions", `revisions-${other.workspaceId}`)),
    ).toBe(false);
    // No probe of every workspace's existence.
    expect(getCalls).not.toContain(other.workspaceId);
  });
});
