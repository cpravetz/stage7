import {
  ToolConfigResolver,
  toolBindingSecretName,
} from "../src/services/ToolConfig";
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

/**
 * The vault holds the values the operator saved from Tools → Configure and from
 * Mission Room's secure form, under `tool:<toolId>:<key>`. Every other name 404s.
 */
const vaultWithToolBindings = (bindings: Record<string, string>) => {
  const calls: string[] = [];
  jest.spyOn(global, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("/api/auth/")) return mintResponse();
    if (url === "http://vault:4000/api/vault/secrets") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          secrets: Object.keys(bindings).map((name) => ({ name })),
        }),
      } as Response;
    }
    const byName = /\/api\/vault\/secrets\/name\/([^/]+)\/decrypt/.exec(url);
    if (byName) {
      const name = decodeURIComponent(byName[1]);
      if (name in bindings) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ plaintext: bindings[name] }),
        } as Response;
      }
      return {
        ok: false,
        status: 404,
        json: async () => ({ error: "Secret not found" }),
      } as Response;
    }
    return {
      ok: false,
      status: 404,
      json: async () => ({ error: "Secret not found" }),
    } as Response;
  });
  return calls;
};

describe("tool binding vault entries", () => {
  it("names the entry the operator saves for this tool", () => {
    expect(
      toolBindingSecretName(
        { id: "send-sms-via-twilio", name: "Send SMS via Twilio" },
        "accountSid",
      ),
    ).toBe("tool:send-sms-via-twilio:accountSid");
  });

  it("resolves required credentials saved under the tool binding instead of requesting them again", async () => {
    vaultWithToolBindings({
      "tool:send-sms-via-twilio:accountSid": "AC-saved-sid",
      "tool:send-sms-via-twilio:authToken": "saved-auth-token",
    });
    const resolved = await new ToolConfigResolver(new Map()).resolveCredentials(
      twilioTool,
      {},
      "exec-twilio",
    );
    expect(resolved.resolved.accountSid).toBe("AC-saved-sid");
    expect(resolved.resolved.authToken).toBe("saved-auth-token");
  });

  it("still reports a genuinely absent credential as missing", async () => {
    vaultWithToolBindings({});
    await expect(
      new ToolConfigResolver(new Map()).resolveCredentials(
        twilioTool,
        {},
        "exec-twilio-2",
      ),
    ).rejects.toBeInstanceOf(CredentialRequiredError);
  });

  it("lets an explicit submitted override win over the stored binding", async () => {
    vaultWithToolBindings({
      "tool:send-sms-via-twilio:accountSid": "AC-stored",
    });
    const overrides = new Map<string, Record<string, string>>([
      [
        "send-sms-via-twilio",
        { accountSid: "AC-submitted", authToken: "submitted-token" },
      ],
    ]);
    const resolved = await new ToolConfigResolver(overrides).resolveCredentials(
      twilioTool,
      {},
      "exec-twilio-3",
    );
    expect(resolved.resolved.accountSid).toBe("AC-submitted");
  });
});
