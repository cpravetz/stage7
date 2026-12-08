import express, { Application } from "express";
import request from "supertest";

/**
 * Route-level tenancy isolation (multi-tenancy).
 *
 * The store proves the queries are scoped; this proves the HTTP routes put the
 * caller's verified scope on those queries and refuse an out-of-scope id. The
 * artifacts service singleton is stubbed, so the suite runs without Mongo while
 * still exercising the real routers and their scope middleware.
 */

jest.mock("../services/ArtifactsService", () => {
  const service = {
    ready: jest.fn(async () => undefined),
    isPersistenceAvailable: jest.fn(() => true),
    getDocument: jest.fn(),
    createDocument: jest.fn(),
    updateDocument: jest.fn(),
    deleteDocument: jest.fn(),
    queryDocuments: jest.fn(),
    getMissionState: jest.fn(),
    listMissionStates: jest.fn(),
    missionOwnedBy: jest.fn(),
    listPendingApprovals: jest.fn(),
    saveMissionState: jest.fn(),
    listMissionEvents: jest.fn(),
    getMissionPlan: jest.fn(),
  };
  return {
    artifactsService: service,
    ArtifactsService: jest.fn(() => service),
  };
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const documentsRoutes = require("../routes/documents").default;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const missionsRoutes = require("../routes/missions").default;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { artifactsService: service } = require("../services/ArtifactsService");

function buildApp(): Application {
  const app = express();
  app.use(express.json());
  app.use("/api/artifacts/documents", documentsRoutes);
  app.use("/api/artifacts/missions", missionsRoutes);
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status((err as { statusCode?: number }).statusCode ?? 500).json({ error: err.message });
  });
  return app;
}

const asTenant = (
  req: request.Test,
  tenantId: string,
  userId: string,
): request.Test =>
  req.set("x-stage7-tenant-id", tenantId).set("x-stage7-user-id", userId);

describe("tenancy isolation at the artifacts routes", () => {
  const app = buildApp();

  beforeEach(() => {
    jest.clearAllMocks();
    (service.isPersistenceAvailable as jest.Mock).mockReturnValue(true);
    (service.ready as jest.Mock).mockResolvedValue(undefined);
  });

  describe("documents", () => {
    it("passes the verified tenant and owner to the store on a read", async () => {
      (service.getDocument as jest.Mock).mockResolvedValue({
        id: "d1",
        tenantId: "tenant-a",
        userId: "alice",
      });
      const res = await asTenant(
        request(app).get("/api/artifacts/documents/d1"),
        "tenant-a",
        "alice",
      );
      expect(res.status).toBe(200);
      expect(service.getDocument).toHaveBeenCalledWith(
        "d1",
        "alice",
        "tenant-a",
      );
    });

    it("stamps the verified tenant and owner on a write, ignoring a body claim", async () => {
      (service.createDocument as jest.Mock).mockImplementation(
        async (doc: unknown) => doc,
      );
      const res = await asTenant(
        request(app).post("/api/artifacts/documents"),
        "tenant-a",
        "alice",
      ).send({
        id: "d1",
        tenantId: "tenant-a",
        collection: "c",
        data: { v: 1 },
      });
      expect(res.status).toBe(201);
      expect(service.createDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "d1",
          tenantId: "tenant-a",
          userId: "alice",
        }),
      );
    });

    it("rejects a body tenant that disagrees with the verified tenant", async () => {
      const res = await asTenant(
        request(app).post("/api/artifacts/documents"),
        "tenant-a",
        "alice",
      ).send({ id: "d1", tenantId: "tenant-b", collection: "c", data: {} });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe("TENANT_MISMATCH");
      expect(service.createDocument).not.toHaveBeenCalled();
    });

    it("refuses an identified caller with no tenant at all", async () => {
      const res = await request(app)
        .post("/api/artifacts/documents")
        .set("x-stage7-user-id", "alice")
        .send({ id: "d1", tenantId: "tenant-a", collection: "c", data: {} });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe("TENANT_CONTEXT_MISSING");
    });
  });

  describe("missions", () => {
    it("answers 403 on tenant mismatch", async () => {
      const res = await asTenant(
        request(app).get("/api/artifacts/missions?tenantId=tenant-b"),
        "tenant-a",
        "alice",
      );
      expect(res.status).toBe(403);
      expect(res.body.code).toBe("TENANT_MISMATCH");
    });

    it("lists only the caller’s tenant/owner missions", async () => {
      (service.listMissionStates as jest.Mock).mockResolvedValue([]);
      await asTenant(
        request(app).get("/api/artifacts/missions"),
        "tenant-a",
        "alice",
      );
      expect(service.listMissionStates).toHaveBeenCalledWith(
        "tenant-a",
        "alice",
      );
    });

    it("answers 404 for a mission outside the caller’s scope", async () => {
      (service.missionOwnedBy as jest.Mock).mockResolvedValue(false);
      const res = await asTenant(
        request(app).get("/api/artifacts/missions/m-foreign"),
        "tenant-a",
        "alice",
      );
      expect(res.status).toBe(404);
      expect(service.missionOwnedBy).toHaveBeenCalledWith(
        "m-foreign",
        "tenant-a",
        "alice",
      );
      // The mission body is never fetched once the scope check fails.
      expect(service.getMissionState).not.toHaveBeenCalled();
    });

    it("guards plan, events, and artifacts sub-resources with the same scope", async () => {
      (service.missionOwnedBy as jest.Mock).mockResolvedValue(false);
      for (const path of ["/plan", "/events", "/artifacts"]) {
        const res = await asTenant(
          request(app).get(`/api/artifacts/missions/m-foreign${path}`),
          "tenant-a",
          "alice",
        );
        expect(res.status).toBe(404);
      }
      expect(service.getMissionPlan).not.toHaveBeenCalled();
      expect(service.listMissionEvents).not.toHaveBeenCalled();
    });

    it("lets an unscoped service caller read any mission (scheduler/runner)", async () => {
      (service.getMissionState as jest.Mock).mockResolvedValue({
        missionId: "m1",
      });
      const res = await request(app).get("/api/artifacts/missions/m1");
      expect(res.status).toBe(200);
      expect(service.getMissionState).toHaveBeenCalledWith(
        "m1",
        undefined,
        undefined,
      );
    });

    it("stamps the verified owner on a created mission", async () => {
      const res = await asTenant(
        request(app).post("/api/artifacts/missions"),
        "tenant-a",
        "alice",
      ).send({
        missionId: "m1",
        tenantId: "tenant-a",
        assistantId: "career",
        status: "pending",
        currentStep: 0,
        totalSteps: 1,
        history: [],
        input: {},
        startedAt: new Date().toISOString(),
      });
      expect(res.status).toBe(201);
      expect(service.saveMissionState).toHaveBeenCalledWith(
        expect.objectContaining({
          missionId: "m1",
          tenantId: "tenant-a",
          createdBy: "alice",
        }),
      );
    });
  });
});
