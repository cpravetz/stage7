import request from "supertest";
import express from "express";
import http from "http";
import { AddressInfo } from "net";
import vaultRoutes from "../routes/vault";

/**
 * The vault routes now require a verified bearer on every endpoint: encrypt /
 * decrypt are restricted to service identities with a vault scope, discovery is
 * tenant-scoped to the caller, and a query/body tenantId is never the source of
 * identity. The auth service is stubbed with a real HTTP server (the same shape
 * the platform uses) so `verifyTokenWithAuthService` behaves as in production.
 */
describe("Vault", () => {
  let app: express.Application;
  let authService: http.Server;
  let previousAuthUrl: string | undefined;

  const USER = "Bearer user-token";
  const SERVICE = "Bearer service-token";

  beforeAll(async () => {
    authService = http.createServer((req, res) => {
      const token = req.headers.authorization?.slice("Bearer ".length);
      if (token === "user-token") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            success: true,
            payload: {
              sub: "user-1",
              tenantId: "tenant-user",
              orgId: "tenant-user",
              type: "user",
            },
          }),
        );
        return;
      }
      if (token === "service-token") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            success: true,
            payload: {
              sub: "svc",
              tenantId: "tenant-1",
              orgId: "tenant-1",
              type: "service",
              permissions: ["vault:read", "vault:write"],
            },
          }),
        );
        return;
      }
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: false }));
    });
    await new Promise<void>((resolve) =>
      authService.listen(0, "127.0.0.1", resolve),
    );
    const authUrl = `http://127.0.0.1:${(authService.address() as AddressInfo).port}`;
    previousAuthUrl = process.env.AUTH_URL;
    process.env.AUTH_URL = authUrl;
  });

  afterAll(async () => {
    if (previousAuthUrl === undefined) delete process.env.AUTH_URL;
    else process.env.AUTH_URL = previousAuthUrl;
    await new Promise<void>((resolve) => authService.close(() => resolve()));
  });

  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use("/api/vault", vaultRoutes);
  });

  describe("POST /api/vault/encrypt", () => {
    it("encrypts plaintext for a service identity", async () => {
      const response = await request(app)
        .post("/api/vault/encrypt")
        .set("Authorization", SERVICE)
        .send({ plaintext: "secret-data" });

      expect(response.status).toBe(200);
      expect(response.body.ciphertext).toBeDefined();
      expect(response.body.keyId).toBe("master-key");
    });

    it("refuses an anonymous caller", async () => {
      const response = await request(app)
        .post("/api/vault/encrypt")
        .send({ plaintext: "x" });
      expect(response.status).toBe(401);
    });

    it("refuses a plain user token (encryption is a service capability)", async () => {
      const response = await request(app)
        .post("/api/vault/encrypt")
        .set("Authorization", USER)
        .send({ plaintext: "x" });
      expect(response.status).toBe(403);
    });

    it("rejects missing plaintext", async () => {
      const response = await request(app)
        .post("/api/vault/encrypt")
        .set("Authorization", SERVICE)
        .send({});
      expect(response.status).toBe(400);
    });
  });

  describe("POST /api/vault/decrypt", () => {
    it("decrypts ciphertext for a service identity", async () => {
      const encryptResponse = await request(app)
        .post("/api/vault/encrypt")
        .set("Authorization", SERVICE)
        .send({ plaintext: "secret-data" });

      const decryptResponse = await request(app)
        .post("/api/vault/decrypt")
        .set("Authorization", SERVICE)
        .send(encryptResponse.body);

      expect(decryptResponse.status).toBe(200);
      expect(decryptResponse.body.plaintext).toBe("secret-data");
    });

    it("is not an open decryption oracle", async () => {
      const encryptResponse = await request(app)
        .post("/api/vault/encrypt")
        .set("Authorization", SERVICE)
        .send({ plaintext: "secret-data" });

      // No identity.
      expect(
        (
          await request(app)
            .post("/api/vault/decrypt")
            .send(encryptResponse.body)
        ).status,
      ).toBe(401);
      // A user identity is not allowed to reach the master key.
      expect(
        (
          await request(app)
            .post("/api/vault/decrypt")
            .set("Authorization", USER)
            .send(encryptResponse.body)
        ).status,
      ).toBe(403);
    });

    it("should reject missing ciphertext", async () => {
      const response = await request(app)
        .post("/api/vault/decrypt")
        .set("Authorization", SERVICE)
        .send({});
      expect(response.status).toBe(400);
    });

    it("persists a secret and never returns plaintext metadata", async () => {
      const createResponse = await request(app)
        .post("/api/vault/secrets")
        .set("Authorization", SERVICE)
        .send({
          name: "mission-test-token",
          plaintext: "secret-data",
          tenantId: "tenant-test",
        });

      expect([200, 201]).toContain(createResponse.status);
      expect(createResponse.body.id).toBeDefined();
      expect(createResponse.body.tenantId).toBe("tenant-test");
      expect(createResponse.body.plaintext).toBeUndefined();

      const decryptResponse = await request(app)
        .get(`/api/vault/secrets/${createResponse.body.id}/decrypt`)
        .set("Authorization", SERVICE)
        .query({ tenantId: "tenant-test" });

      expect(decryptResponse.status).toBe(200);
      expect(decryptResponse.body.plaintext).toBe("secret-data");
    });
  });

  describe("Tenant-scoped discovery and durable reconciliation", () => {
    it("requires tenant context for secret listing", async () => {
      const response = await request(app).get("/api/vault/secrets");
      expect(response.status).toBe(401);
    });

    it("does not grant tenant context from the X-Tenant-Id header alone", async () => {
      const response = await request(app)
        .get("/api/vault/secrets")
        .set("X-Tenant-Id", "tenant-a");
      expect(response.status).toBe(401);
    });

    it("refuses discovery without a verified identity", async () => {
      const response = await request(app).get("/api/vault/discovery");
      expect(response.status).toBe(401);
    });

    it("discovers only the caller's own tenant for a user identity", async () => {
      await request(app)
        .post("/api/vault/secrets")
        .set("Authorization", SERVICE)
        .send({ name: "user-disc", plaintext: "a", tenantId: "tenant-user" });

      const response = await request(app)
        .get("/api/vault/discovery")
        .set("Authorization", USER)
        .query({ tenantId: "tenant-user" });

      expect(response.status).toBe(200);
      expect(response.body.tenantId).toBe("tenant-user");
      expect(
        response.body.secrets.some((s: any) => s.name === "user-disc"),
      ).toBe(true);
    });

    it("refuses a user identity naming another tenant", async () => {
      await request(app)
        .get("/api/vault/discovery")
        .set("Authorization", USER)
        .query({ tenantId: "tenant-other" })
        .then((res) => expect(res.status).toBe(403));
      await request(app)
        .get("/api/vault/secrets/name/some-secret")
        .set("Authorization", USER)
        .query({ tenantId: "tenant-other" })
        .then((res) => expect(res.status).toBe(403));
    });

    it("lets a vault-scoped service designate a tenant (internal resolution)", async () => {
      const response = await request(app)
        .get("/api/vault/discovery")
        .set("Authorization", SERVICE)
        .query({ tenantId: "tenant-a" });
      expect(response.status).toBe(200);
      expect(response.body.tenantId).toBe("tenant-a");
    });

    it("reconciles duplicate create/ensure attempts durably", async () => {
      const first = await request(app)
        .post("/api/vault/secrets/ensure")
        .set("Authorization", SERVICE)
        .send({ name: "same-secret", plaintext: "one", tenantId: "tenant-r" });
      expect([200, 201]).toContain(first.status);

      const second = await request(app)
        .post("/api/vault/secrets/ensure")
        .set("Authorization", SERVICE)
        .send({ name: "same-secret", plaintext: "two", tenantId: "tenant-r" });
      expect(second.status).toBe(200);
      expect(second.body.id).toBe(first.body.id);
      expect(second.body.existed).toBe(true);

      const list = await request(app)
        .get("/api/vault/secrets")
        .set("Authorization", SERVICE)
        .query({ tenantId: "tenant-r" });
      expect(list.status).toBe(200);
      const matches = list.body.secrets.filter(
        (s: any) => s.name === "same-secret",
      );
      expect(matches).toHaveLength(1);
    });

    it("isolates secrets by tenant", async () => {
      await request(app)
        .post("/api/vault/secrets")
        .set("Authorization", SERVICE)
        .send({ name: "scoped", plaintext: "x", tenantId: "tenant-x" });
      const other = await request(app)
        .get("/api/vault/secrets/name/scoped")
        .set("Authorization", SERVICE)
        .query({ tenantId: "tenant-y" });
      expect(other.status).toBe(404);
    });
  });
});
