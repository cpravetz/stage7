/**
 * ProbeExecutor — the sandbox a harness candidate is judged in.
 *
 * The Harness² inner loop proposes an edit, and the edit is only worth
 * composing if it survives contact with reality. "Contact with reality" has to
 * happen somewhere that is not production: a probe that writes to the live
 * store, or calls out to a live API, has changed the world it was supposed to
 * be reasoning about, and the evidence it produces is then worthless.
 *
 * So a probe runs in an ephemeral workspace with:
 *
 *   - an empty working directory that is deleted when the run ends
 *   - an environment built from an allowlist, not inherited — no production
 *     persistence variables, no credentials, nothing that names a live store
 *   - the network off by default, enforced with a network namespace where the
 *     platform allows it
 *   - a wall-clock budget and an output cap, both enforced by killing the
 *     process group
 *   - a check afterwards that the production roots named by the caller were not
 *     written to
 *
 * The read-only guarantee is mode-based, not a kernel sandbox: input fixtures
 * are written 0444 and the workspace is disposable. That is "read-only where
 * possible" — enough to keep a probe from corrupting the fixture it was given,
 * not enough to survive a probe that deliberately tries to escape.
 *
 * The mechanics live beside this file: `probe/probeProcess.ts` (interpreter
 * resolution, allowlisted environment, namespace probe, process-group spawn)
 * and `probe/probeFiles.ts` (workspace lifecycle, input materialisation,
 * production-mutation scan, output validation). This module is the
 * orchestrator that composes them into `run()`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createProbeProcessRuntime } from "./probe/probeProcess";
import {
  createWorkspace,
  findProductionMutations,
  materialiseInputs,
  removeWorkspace,
  validateOutput,
} from "./probe/probeFiles";
import type {
  ProbeDirs,
  ProbeExecutorOptions,
  ProbeResult,
  ProbeSpec,
} from "./probe/types";

export type {
  ProbeExecutorOptions,
  ProbeExpectation,
  ProbeLanguage,
  ProbeResult,
  ProbeSpec,
} from "./probe/types";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;

export class ProbeExecutor {
  private readonly defaultTimeoutMs: number;
  private readonly maxTimeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly rootDir: string;
  private readonly processRuntime = createProbeProcessRuntime();

  constructor(options: ProbeExecutorOptions = {}) {
    this.defaultTimeoutMs = Math.min(
      options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
      options.maxTimeoutMs ?? MAX_TIMEOUT_MS,
    );
    this.maxTimeoutMs = options.maxTimeoutMs ?? MAX_TIMEOUT_MS;
    this.maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
    this.rootDir = options.rootDir ?? os.tmpdir();
  }

  /**
   * Runs one probe and reports what came out.
   *
   * Never throws: a probe that cannot start is a failed probe, not a failed
   * call, because the caller is deciding whether to accept an edit and a
   * thrown error would skip that decision.
   */
  async run(spec: ProbeSpec): Promise<ProbeResult> {
    const probeId = spec.probeId ?? `probe_${randomUUID()}`;
    const startedAt = Date.now();
    const warnings: string[] = [];
    const workspace = createWorkspace(this.rootDir);

    const base: ProbeResult = {
      probeId,
      ok: false,
      exitCode: null,
      signal: null,
      stdout: "",
      stderr: "",
      durationMs: 0,
      timedOut: false,
      truncated: false,
      networkIsolation: "best-effort",
      warnings,
    };

    try {
      const dirs = this.prepareWorkspace(workspace, spec);
      const invocation = this.processRuntime.resolveInvocation(
        spec,
        dirs.workDir,
      );
      if ("error" in invocation) {
        return {
          ...base,
          error: invocation.error,
          durationMs: Date.now() - startedAt,
        };
      }

      const isolation = this.resolveIsolation(spec, warnings);
      if (
        spec.requireNetworkIsolation &&
        isolation.networkIsolation !== "enforced"
      ) {
        return {
          ...base,
          networkIsolation: isolation.networkIsolation,
          error:
            "network isolation was required but the platform could not provide it",
          durationMs: Date.now() - startedAt,
        };
      }
      return await this.executeProbe(spec, base, {
        workspace,
        dirs,
        argv: invocation.argv,
        networkIsolation: isolation.networkIsolation,
        startedAt,
      });
    } catch (error) {
      return {
        ...base,
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startedAt,
      };
    } finally {
      if (!spec.keepWorkspace) removeWorkspace(workspace);
    }
  }

  /** Creates the workspace sub-directories and materialises inputs. */
  private prepareWorkspace(workspace: string, spec: ProbeSpec): ProbeDirs {
    const dirs = {
      workspace,
      workDir: path.join(workspace, "work"),
      inputDir: path.join(workspace, "in"),
      outputDir: path.join(workspace, "out"),
      tmpDir: path.join(workspace, "tmp"),
    };
    fs.mkdirSync(dirs.workDir, { recursive: true });
    fs.mkdirSync(dirs.inputDir, { recursive: true });
    fs.mkdirSync(dirs.outputDir, { recursive: true });
    fs.mkdirSync(dirs.tmpDir, { recursive: true });

    // The read-only copy lives in `in/`; the working directory gets an
    // ordinary copy so a probe that rewrites its own input still behaves the
    // way a script normally does.
    materialiseInputs(spec.files ?? {}, dirs.inputDir, { readOnly: true });
    materialiseInputs(spec.files ?? {}, dirs.workDir, { readOnly: false });
    return dirs;
  }

  private resolveIsolation(
    spec: ProbeSpec,
    warnings: string[],
  ): { networkIsolation: "enforced" | "best-effort" } {
    const networkIsolation =
      spec.network === "on"
        ? "best-effort"
        : this.processRuntime.resolveNetworkIsolation();
    if (spec.network !== "on" && networkIsolation === "best-effort") {
      warnings.push(
        "the platform refused a network namespace; the probe ran with proxy black-holes only",
      );
    }
    return { networkIsolation };
  }

  private async executeProbe(
    spec: ProbeSpec,
    base: ProbeResult,
    run: {
      workspace: string;
      dirs: ProbeDirs;
      argv: string[];
      networkIsolation: "enforced" | "best-effort";
      startedAt: number;
    },
  ): Promise<ProbeResult> {
    const { workspace, dirs, argv, networkIsolation, startedAt } = run;
    const env = this.processRuntime.buildEnv(spec, {
      ...dirs,
      probeId: base.probeId,
    });
    const timeoutMs = Math.min(
      spec.timeoutMs ?? this.defaultTimeoutMs,
      this.maxTimeoutMs,
    );

    const output = await this.processRuntime.spawnProbe(argv, {
      cwd: dirs.workDir,
      env,
      timeoutMs,
      networkIsolation,
      maxOutputBytes: this.maxOutputBytes,
    });

    const result: ProbeResult = {
      ...base,
      exitCode: output.exitCode,
      signal: output.signal,
      stdout: output.stdout,
      stderr: output.stderr,
      timedOut: output.timedOut,
      truncated: output.truncated,
      networkIsolation,
      durationMs: Date.now() - startedAt,
    };

    this.applyExitStatus(result, output, spec, timeoutMs);
    this.applyMutations(result, spec.productionRoots ?? [], startedAt);
    if (result.ok) {
      const validation = validateOutput(output.stdout, spec.expect);
      if (validation.error) {
        result.ok = false;
        result.validationError = validation.error;
      } else {
        result.structured = validation.structured;
      }
    }
    if (spec.keepWorkspace) {
      result.workspacePath = workspace;
    }
    return result;
  }

  private applyExitStatus(
    result: ProbeResult,
    output: { exitCode: number | null; stderr: string },
    spec: ProbeSpec,
    timeoutMs: number,
  ): void {
    const successExitCodes = spec.successExitCodes ?? [0];
    if (result.timedOut) {
      result.error = `the probe exceeded its ${timeoutMs}ms budget and was killed`;
    } else if (
      output.exitCode === null ||
      !successExitCodes.includes(output.exitCode)
    ) {
      result.error =
        output.stderr.trim() || `the probe exited with code ${output.exitCode}`;
    } else {
      // The exit code says the program ran; whether it demonstrated anything
      // is settled by the output expectation.
      result.ok = true;
    }
  }

  private applyMutations(
    result: ProbeResult,
    roots: string[],
    startedAt: number,
  ): void {
    const mutations = findProductionMutations(roots, startedAt);
    if (mutations.length > 0) {
      result.productionMutations = mutations;
      result.ok = false;
      result.error = `the probe wrote to production state: ${mutations.slice(0, 5).join(", ")}`;
    }
  }
}
