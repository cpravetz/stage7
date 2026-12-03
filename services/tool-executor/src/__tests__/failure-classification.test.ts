import { ErrorHandler, ErrorCategory } from "../utils/ErrorHandler";

/**
 * The tool-executor is the plugin's client. When a plugin fails it must decide
 * WHO can fix the failure and tell the agent what to do — an opaque "Internal
 * server error" leaves the agent unable to cope. These pin that contract.
 */
describe("plugin failure classification", () => {
  it("treats a provider credential rejection as the user's to fix", () => {
    const c = ErrorHandler.classify(
      "HTTP 401: Invalid Username",
      "send_sms_twilio",
      { statusCode: 401 },
    );
    expect(c.category).toBe(ErrorCategory.PROVIDER_AUTH);
    expect(c.owner).toBe("user");
    expect(c.retryable).toBe(false);
    expect(c.codeHealable).toBe(false);
    expect(c.remediation).toMatch(/credential/i);
  });

  it("treats a malformed provider request as a healable plugin defect, not a missing tool", () => {
    // Regression: "not found" used to classify as MISSING_TOOL, sending the agent
    // to look for a different tool when the real fix was this tool's own path.
    const c = ErrorHandler.classify(
      "The requested resource /2010-04-01/Accounts/AC1/Messages.json was not found",
      "send_sms_twilio",
      { statusCode: 404 },
    );
    expect(c.category).toBe(ErrorCategory.PLUGIN_DEFECT);
    expect(c.category).not.toBe(ErrorCategory.MISSING_TOOL);
    expect(c.owner).toBe("self");
    expect(c.codeHealable).toBe(true);
    expect(ErrorHandler.isCodeExecutionError(c)).toBe(true);
  });

  it("treats a documented provider business rule as unfixable by code or inputs", () => {
    const c = ErrorHandler.classify(
      "Trial accounts cannot send to unverified numbers",
      "send_sms_twilio",
      { statusCode: 422 },
    );
    expect(c.category).toBe(ErrorCategory.PROVIDER_REJECTION);
    expect(c.owner).toBe("provider");
    expect(c.retryable).toBe(false);
    expect(c.codeHealable).toBe(false);
  });

  it("never leaves the agent without a next step", () => {
    // Even a truly unattributable failure must carry an explicit remediation.
    const c = ErrorHandler.classify("Internal server error", "some-tool");
    expect(c.remediation).toBeTruthy();
    expect(c.owner).toBeDefined();
  });

  it("classifies a transport failure as retryable and self-owned", () => {
    const c = ErrorHandler.classify("fetch failed ECONNREFUSED", "some-tool");
    expect(c.category).toBe(ErrorCategory.NETWORK);
    expect(c.retryable).toBe(true);
    expect(c.owner).toBe("self");
  });
});
