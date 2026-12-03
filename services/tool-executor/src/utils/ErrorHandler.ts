import { Tool } from '../types';

/**
 * ErrorSeverity — how serious is this error?
 * - transient: retryable (network, timeout)
 * - permanent: won't fix itself (missing tool, bad config)
 * - user: the user must do something (missing input, not-connected)
 */
export enum ErrorSeverity {
  TRANSIENT = 'transient',
  PERMANENT = 'permanent',
  USER = 'user',
}

/**
 * ErrorCategory — what kind of error is this?
 *
 * These are deliberately distinct because each implies a different FIX. The
 * tool-executor is the plugin's client, so it must say not just what failed but
 * whether it can repair it itself, whether the agent can by changing inputs, or
 * whether only the user (credentials) or the provider can resolve it.
 */
export enum ErrorCategory {
  TIMEOUT = 'timeout',
  MISSING_TOOL = 'missing_tool',
  NOT_CONNECTED = 'not_connected',
  EXECUTION = 'execution',
  NETWORK = 'network',
  VALIDATION = 'validation',
  /**
   * The plugin misuses the provider API — wrong HTTP method, path, parameter
   * name, encoding or header scheme. The code is data, so the executor can heal
   * it. Never a reason to give up or to go looking for a different tool.
   */
  PLUGIN_DEFECT = 'plugin_defect',
  /** The provider rejected the credentials (401/403, invalid username/key). */
  PROVIDER_AUTH = 'provider_auth',
  /**
   * The provider returned a permanent business-rule refusal it documents (a
   * trial-account restriction, an unverified sender, an invalid recipient).
   * Retrying identically cannot succeed and no code change is correct.
   */
  PROVIDER_REJECTION = 'provider_rejection',
  UNKNOWN = 'unknown',
}

/**
 * Who can repair this failure, in the order the executor should attempt:
 * `self` (the executor heals the plugin code / re-derives input), `agent`, then
 * `user` (credentials only), then `provider`. `none` means no action is known.
 */
export type FailureOwner = 'self' | 'agent' | 'user' | 'provider' | 'none';

export interface ClassifiedError {
  category: ErrorCategory;
  severity: ErrorSeverity;
  message: string;
  userMessage: string;
  retryable: boolean;
  originalError?: string;
  /** Who can fix it. `self` is the executor (code is data); `agent` may change inputs. */
  owner?: FailureOwner;
  /**
   * Concrete next step for the agent. Always present: the agent must be able to
   * cope with the failure, so an opaque "internal server error" is not enough.
   */
  remediation?: string;
  /** True when the current plugin code is the thing to change. */
  codeHealable?: boolean;
  /** Provider status code, when the failure came from a provider response. */
  statusCode?: number;
}

/**
 * ErrorHandler class — classifies errors and routes them appropriately.
 *
 * Design principles (from docs/assistants_design_0922_v7.md, the current design doc):
 * 1. Missing tools → permanent error with helpful message
 * 2. Timeouts → transient error, retryable
 * 3. Not-connected → user error, assistant-addressable
 * 4. Code errors → go to the code-healing path (already exists in ToolExecutor)
 * 5. Data/state errors → assistant-addressable, not code errors
 */
export class ErrorHandler {
  /**
   * Classify an error message into a structured ClassifiedError.
   *
   * `context` carries what the executor already knows about the call (the
   * provider status it saw, the tool's declared endpoint), because the same
   * words mean different things at different layers: "not found" in a provider
   * body is a wrong PATH in the plugin, not a missing tool in the catalog.
   */
  static classify(
    error: string,
    toolId?: string,
    context: { statusCode?: number; providerMessage?: string } = {},
  ): ClassifiedError {
    const msg = String(error ?? '').trim();
    if (!msg) {
      // Callers must pass a real error; never reach here in practice.
      throw new Error('ErrorHandler.classify requires a non-empty error string');
    }
    const statusCode = context.statusCode;
    const providerMessage = context.providerMessage ?? msg;

    // Provider auth rejection: the credentials themselves were refused. Only the
    // user can supply a different secret, so this is NOT retryable and NOT a code
    // defect.
    if (
      statusCode === 401
      || /invalid username|authenticate|unauthorized|invalid (?:api )?key|invalid token|authentication failed|incorrect signature/i.test(providerMessage)
    ) {
      return {
        category: ErrorCategory.PROVIDER_AUTH,
        severity: ErrorSeverity.USER,
        message: msg,
        userMessage: 'The provider rejected the configured credentials. Update the saved credentials for this tool and retry.',
        retryable: false,
        originalError: msg,
        owner: 'user',
        remediation: 'The provider refused the saved credentials (401/authentication failed). Ask the user to correct the credential values; do not retry the identical call.',
        codeHealable: false,
        statusCode,
      };
    }

    // A provider request-shape defect: wrong method, path, parameter or encoding.
    // The plugin's code is data, so the executor can heal it. Checked before the
    // generic "not found" rules below, which would otherwise mislabel it as a
    // missing tool.
    if (
      (statusCode !== undefined && statusCode >= 400 && statusCode < 500 && statusCode !== 401 && statusCode !== 403 && statusCode !== 422)
      || /was not found|no such (?:resource|endpoint)|unrecognized|missing required parameter|invalid parameter|not a valid (?:url|phone|email)|unsupported media type|method not allowed/i.test(providerMessage)
    ) {
      return {
        category: ErrorCategory.PLUGIN_DEFECT,
        severity: ErrorSeverity.PERMANENT,
        message: msg,
        userMessage: `The tool's request to the provider was rejected as malformed: ${providerMessage}`,
        retryable: true,
        originalError: msg,
        owner: 'self',
        remediation: 'The provider rejected the request shape (method/path/parameter). The executor will repair the plugin code and retry; no user action is needed.',
        codeHealable: true,
        statusCode,
      };
    }

    // A documented, permanent provider business rule (trial-account restriction,
    // unverified destination, etc.). Retrying identically cannot succeed, and no
    // code change is correct, so name it plainly for the agent. Checked BEFORE
    // the request-shape rule: "not verified" is a business rule, not a defect.
    if (
      statusCode === 422
      || /trial account|unverified|not verified|must be verified|not permitted|cannot send|cannot be sent|blocked|opted out|invalid (?:to|from) (?:number|address)/i.test(providerMessage)
    ) {
      return {
        category: ErrorCategory.PROVIDER_REJECTION,
        severity: ErrorSeverity.PERMANENT,
        message: msg,
        userMessage: `The provider refused the operation: ${providerMessage}`,
        retryable: false,
        originalError: msg,
        owner: 'provider',
        remediation: 'The provider refused this operation under a documented rule (e.g. an unverified recipient or account restriction). Report the specific rule; changing the inputs or the plugin code will not help.',
        codeHealable: false,
        statusCode,
      };
    }

    // Timeout detection
    if (/timed out|timeout|TIMEOUT/i.test(msg)) {
      return {
        category: ErrorCategory.TIMEOUT,
        severity: ErrorSeverity.TRANSIENT,
        message: msg,
        userMessage: 'The operation took too long and was cancelled. This may be due to a slow external service. Please try again.',
        retryable: true,
        originalError: msg,
        owner: 'self',
        remediation: 'The call timed out. Retry once with backoff; if it keeps timing out the provider is slow or unreachable.',
        codeHealable: false,
      };
    }

    // Missing tool detection
    if (/Tool not found|tool not found|not registered|not in registry/i.test(msg)) {
      return {
        category: ErrorCategory.MISSING_TOOL,
        severity: ErrorSeverity.PERMANENT,
        message: msg,
        userMessage: toolId
          ? `The tool "${toolId}" is not available. This is a configuration issue — please contact support.`
          : 'A required tool is not available. This is a configuration issue — please contact support.',
        retryable: false,
        originalError: msg,
        owner: 'self',
        remediation: 'No such tool is registered. The system must discover, compose, or create and verify a capability rather than repeating this call.',
        codeHealable: false,
      };
    }

    // Not-connected detection
    if (/not.connected|not connected|not-connected|not_connected/i.test(msg)) {
      return {
        category: ErrorCategory.NOT_CONNECTED,
        severity: ErrorSeverity.USER,
        message: msg,
        userMessage: msg, // Already user-friendly from the wrapper
        retryable: false,
        originalError: msg,
        owner: 'user',
        remediation: 'The service is not connected. Ask the user to connect it, then retry.',
        codeHealable: false,
      };
    }

    // Network errors
    if (/fetch failed|ECONNREFUSED|ENOTFOUND|network error|Network error/i.test(msg)) {
      return {
        category: ErrorCategory.NETWORK,
        severity: ErrorSeverity.TRANSIENT,
        message: msg,
        userMessage: 'Could not connect to the external service. Please check your connection and try again.',
        retryable: true,
        originalError: msg,
        owner: 'self',
        remediation: 'The provider could not be reached. Retry with backoff; the endpoint may be down or the URL wrong.',
        codeHealable: false,
      };
    }

    // Validation errors
    if (/invalid|validation|schema|required field/i.test(msg)) {
      return {
        category: ErrorCategory.VALIDATION,
        severity: ErrorSeverity.USER,
        message: msg,
        userMessage: msg,
        retryable: false,
        originalError: msg,
        owner: 'agent',
        remediation: 'An input failed validation. Change the offending input value rather than repeating it.',
        codeHealable: false,
      };
    }

    // Execution errors (code ran but failed)
    if (/execution|exitCode|error:/i.test(msg)) {
      return {
        category: ErrorCategory.EXECUTION,
        severity: ErrorSeverity.TRANSIENT,
        message: msg,
        userMessage: 'The tool encountered an execution error. The code healing system will attempt to fix it automatically.',
        retryable: true,
        originalError: msg,
        owner: 'self',
        remediation: 'The plugin code raised an error. The executor will attempt to heal the code and retry.',
        codeHealable: true,
      };
    }

    // Default: unknown — still name what the agent can do, so it never has to
    // guess from an opaque message.
    return {
      category: ErrorCategory.UNKNOWN,
      severity: ErrorSeverity.PERMANENT,
      message: msg,
      userMessage: `Tool execution failed: ${msg}`,
      retryable: false,
      originalError: msg,
      owner: 'none',
      remediation: 'The failure could not be attributed to the plugin, the inputs, or the credentials. Report the exact message; do not blindly retry.',
      codeHealable: false,
      statusCode,
    };
  }

  /**
   * Format a ClassifiedError for the tool execution result.
   * Returns a user-friendly error object that the frontend can display.
   */
  static formatResult(classified: ClassifiedError): { error: string; exitCode: number; classified?: ClassifiedError } {
    return {
      error: classified.userMessage,
      exitCode: -1,
      classified,
    };
  }

  /**
   * Check if an error is a code execution error that should go through the healing path.
   *
   * A PLUGIN_DEFECT (a provider rejecting the request shape) is included: the
   * plugin code is data, and a wrong method/path/parameter is exactly the class
   * of defect healing exists to repair. Excluding it was why a malformed request
   * reached the agent as an unfixable failure.
   */
  static isCodeExecutionError(classified: ClassifiedError): boolean {
    return classified.category === ErrorCategory.EXECUTION ||
           classified.category === ErrorCategory.TIMEOUT ||
           classified.codeHealable === true;
  }

  /**
   * Check if an error is assistant-addressable (user can fix it by providing input).
   */
  static isAssistantAddressable(classified: ClassifiedError): boolean {
    return classified.severity === ErrorSeverity.USER ||
           classified.category === ErrorCategory.NOT_CONNECTED ||
           classified.category === ErrorCategory.VALIDATION;
  }
}

export default ErrorHandler;