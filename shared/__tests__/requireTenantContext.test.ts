import request from "supertest";
import express, { Request, Response } from "express";
import {
  isAdminRequest,
  requestRoles,
  requestTenantId,
  requestUserId,
  requireAdmin,
  requireAuthenticatedContext,
  requireTenantContext,
} from "../src/middleware/requireTenantContext";

/**
 * The shared tenant/owner guards every service mounts. These rules are the
 * backbone of multi-tenant isolation: a verified identity is a fact from the
 * gateway, a body/query value is only a claim, and an identity with no tenant
 * cannot be safely scoped and must be refused.
 */

function appWith(...middleware: express.RequestHandler[]): express.Application {
  const app = express();
  app.use(express.json());
  app.use(requireTenantContext());
  for (const handler of middleware) {
    app.use(handler);
  }
  app.all("*", (req: Request, res: Response) => {
    res.json({
      tenantId: requestTenantId(req) ?? null,
      userId: requestUserId(req) ?? null,
      roles: requestRoles(req),
      admin: isAdminRequest(req),
    });
  });
  return app;
}

describe("requireTenantContext", () => {
  it("captures the verified tenant/user/org from stamped headers", async () => {
    const res = await request(appWith())
      .get("/x")
      .set("x-stage7-tenant-id", "tenant-a")
      .set("x-stage7-user-id", "user-1");
    expect(res.status).toBe(200);
    expect(res.body.tenantId).toBe("tenant-a");
    expect(res.body.userId).toBe("user-1");
  });

  it("rejects a body tenant that disagrees with the verified tenant", async () => {
    const res = await request(appWith())
      .post("/x")
      .set("x-stage7-tenant-id", "tenant-a")
      .send({ tenantId: "tenant-b" });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("TENANT_MISMATCH");
  });

  it("rejects a query tenant that disagrees with the verified tenant", async () => {
    const res = await request(appWith())
      .get("/x?tenantId=tenant-b")
      .set("x-stage7-tenant-id", "tenant-a");
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("TENANT_MISMATCH");
  });

  it("keeps a service caller (no identity headers) unscoped", async () => {
    const res = await request(appWith()).get("/x");
    expect(res.status).toBe(200);
    expect(res.body.tenantId).toBeNull();
    expect(res.body.userId).toBeNull();
  });
});

describe("requireAuthenticatedContext", () => {
  it("refuses an identified caller that carries no verified tenant", async () => {
    const res = await request(appWith(requireAuthenticatedContext()))
      .get("/x")
      .set("x-stage7-user-id", "user-1");
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("TENANT_CONTEXT_MISSING");
  });

  it("admits an identified caller with a tenant and a service caller", async () => {
    expect(
      (
        await request(appWith(requireAuthenticatedContext()))
          .get("/x")
          .set("x-stage7-user-id", "user-1")
          .set("x-stage7-tenant-id", "tenant-a")
      ).status,
    ).toBe(200);
    // A service caller has no identity at all.
    expect(
      (await request(appWith(requireAuthenticatedContext())).get("/x")).status,
    ).toBe(200);
  });
});

describe("requireAdmin", () => {
  it("refuses a plain user and admits an admin-role user", async () => {
    const plain = await request(appWith(requireAdmin()))
      .get("/x")
      .set("x-stage7-user-id", "user-1")
      .set("x-stage7-tenant-id", "tenant-a")
      .set("x-stage7-roles", "user");
    expect(plain.status).toBe(403);
    expect(plain.body.code).toBe("ADMIN_REQUIRED");

    const admin = await request(appWith(requireAdmin()))
      .get("/x")
      .set("x-stage7-user-id", "user-2")
      .set("x-stage7-tenant-id", "tenant-a")
      .set("x-stage7-roles", "user,admin");
    expect(admin.status).toBe(200);
    expect(admin.body.roles).toEqual(["user", "admin"]);
  });

  it("admits a service caller that presents no identity", async () => {
    expect((await request(appWith(requireAdmin())).get("/x")).status).toBe(200);
  });
});
