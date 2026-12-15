/** Public types of the ProbeExecutor sandbox contract. */

export type ProbeLanguage = "javascript" | "typescript" | "python" | "shell";

export interface ProbeExpectation {
  /** `json` parses stdout as JSON before the probe can pass. */
  format: "json" | "text";
  /** Dot-separated paths that must be present in the parsed output. */
  requiredFields?: string[];
}

export interface ProbeSpec {
  /** Stable id, echoed into the evidence log. */
  probeId?: string;
  language?: ProbeLanguage;
  /** Inline program text. Written into the ephemeral workspace and run there. */
  source?: string;
  /** Explicit program. Mutually exclusive with `source`. */
  command?: string;
  args?: string[];
  /** Files materialised into the workspace as read-only inputs. */
  files?: Record<string, string>;
  /** Environment variables to expose, by name. Names are checked, not trusted. */
  env?: Record<string, string>;
  /** Wall-clock budget. Default 15s, capped at 60s. */
  timeoutMs?: number;
  /** Network access. `off` (the default) isolates the run. */
  network?: "off" | "on";
  /** Fail the probe outright when the network could not be isolated. */
  requireNetworkIsolation?: boolean;
  /** Exit codes that count as success. Default `[0]`. */
  successExitCodes?: number[];
  expect?: ProbeExpectation;
  /** Directories that must be untouched by the run. */
  productionRoots?: string[];
  /** Keep the ephemeral workspace on disk, for debugging a failed probe. */
  keepWorkspace?: boolean;
}

export interface ProbeResult {
  probeId: string;
  ok: boolean;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  truncated: boolean;
  /**
   * `enforced` when the run happened in a network namespace, `best-effort` when
   * the platform refused one and only the proxy black-hole is standing between
   * the probe and the network.
   */
  networkIsolation: "enforced" | "best-effort";
  workspacePath?: string;
  /** Parsed stdout, when the probe was expected to emit JSON. */
  structured?: unknown;
  error?: string;
  validationError?: string;
  /** Production paths the run wrote to. Any entry fails the probe. */
  productionMutations?: string[];
  warnings: string[];
}

export interface ProbeExecutorOptions {
  defaultTimeoutMs?: number;
  maxTimeoutMs?: number;
  maxOutputBytes?: number;
  /** Where the ephemeral workspaces are created. Defaults to the OS temp dir. */
  rootDir?: string;
}

export interface ProbeDirs {
  workspace: string;
  workDir: string;
  inputDir: string;
  outputDir: string;
  tmpDir: string;
  probeId?: string;
}

export interface ProbeRunOutput {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}
