import { ToolConfigResolver } from "../src/services/ToolConfig";
import { Tool, CredentialRequiredError } from "../src/types";
import { credentialProvider } from "../src/services/CredentialProvider";

const SERVICE_AUTH_ENV: Record<string, string> = {
  TOOL_EXECUTOR_SERVICE_ID: "tool-executor-test",
  TOOL_EXECUTOR_SERVICE_API_KEY: "test-api-key",
};
beforeAll(() => {
  for (const [k, v] of Object.entries(SERVICE_AUTH_ENV)) process.env[k] = v;
});
afterEach(() => {
  jest.restoreAllMocks();
  credentialProvider.invalidate();
});

const mintResponse = () =>
  ({
    ok: true,
    status: 200,
    json: async () => ({ success: true, token: "test-service-token" }),
  }) as Response;

const twilioTool: Tool = {
  id: "send-sms-via-twilio",
  name: "Send SMS via Twilio",
  description: "Send an SMS through Twilio",
  type: "code",
  configSchema: {
    type: "object",
    properties: {
      accountSid: {
        type: "string",
        vaultSecretId: "twilio-account-sid",
        label: "accountSid",
      },
      authToken: {
        type: "string",
        vaultSecretId: "twilio-auth-token",
        label: "authToken",
        sensitive: true,
      },
    },
    required: ["accountSid", "authToken"],
  },
  manifest: {},
  createdAt: new Date(),
  updatedAt: new Date(),
};

it("repro: does the resolver find values saved by the Tools page binding?", async () => {
  const urls: string[] = [];
  jest.spyOn(global, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("/api/auth/")) return mintResponse();
    if (url === "http://vault:4000/api/vault/secrets") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          secrets: [
            { name: "tool:send-sms-via-twilio:accountSid" },
            { name: "tool:send-sms-via-twilio:authToken" },
          ],
        }),
      } as Response;
    }
    if (url.includes("/api/vault/secrets/")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ plaintext: "value" }),
      } as Response;
    }
    return { ok: false, status: 500, json: async () => ({}) } as Response;
  });
  const resolver = new ToolConfigResolver(new Map());
  let error: unknown;
  try {
    await resolver.resolveCredentials(twilioTool, {}, "exec-twilio");
  } catch (e) {
    error = e;
  }
  console.log(
    "VAULT CALLS:",
    urls
      .filter((u) => u.includes("/api/vault/"))
      .map((u) => decodeURIComponent(u.replace("http://vault:4000", ""))),
  );
  if (error instanceof CredentialRequiredError) {
    console.log(
      "MISSING:",
      error.request.missingCredentials.map((c) => c.key),
    );
  } else {
    console.log("ERROR:", error);
  }
});
