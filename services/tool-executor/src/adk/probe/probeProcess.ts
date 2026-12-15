/**
 * Process isolation helpers for ProbeExecutor.
 *
 * Owns the "how does the probe run" half of the sandbox contract: resolving
 * the interpreter invocation, building an allowlisted environment, deciding
 * whether a network namespace is available, and spawning the probe in its own
 * process group so the timeout kills the whole tree.
 */

import { spawn, spawnSync, type ChildProcess } from "child_process";
import fs from "node:fs";
import path from "node:path";
import { logger } from "@stage7/shared";
import type { ProbeDirs, ProbeRunOutput, ProbeSpec } from "./types";

export type { ProbeDirs, ProbeRunOutput } from "./types";

export type ProbeInvocation = { argv: string[] } | { error: string };

/**
 * Environment names a probe never receives, however the caller asks.
 *
 * The base environment is *not* inherited, so these are the names that would
 * slip back in through an explicit allowlist entry. Two groups matter: the
 * persistence variables that point a run at a live store, and anything that
 * looks like a credential.
 */
const BLOCKED_ENV_PATTERNS: RegExp[] = [
  /^STORAGE_DIR$/i,
  /_HOME$/i,
  /^VAULT_/i,
  /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_KEY|CREDENTIALS?)$/i,
  /^(AWS|OPENAI|ANTHROPIC|GOOGLE|AZURE|GCP|STRIPE|SLACK|GITHUB|GITLAB)_/i,
  /^(DATABASE_URL|MONGO_?URI|REDIS_URL)$/i,
];

/** A routable-looking address that nothing listens on. */
const BLACKHOLE_PROXY = "http://127.0.0.1:9";



export interface SpawnProbeOptions {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  networkIsolation: "enforced" | "best-effort";
  maxOutputBytes: number;
}

export interface ProbeProcessRuntime {
  resolveInvocation(spec: ProbeSpec, workDir: string): ProbeInvocation;
  buildEnv(spec: ProbeSpec, dirs: ProbeDirs): Record<string, string>;
  resolveNetworkIsolation(): "enforced" | "best-effort";
  spawnProbe(
    argv: string[],
    options: SpawnProbeOptions,
  ): Promise<ProbeRunOutput>;
}

/** Creates the per-instance process runtime behind a ProbeExecutor. */
export function createProbeProcessRuntime(): ProbeProcessRuntime {
  // `null` until the platform has been asked whether it can isolate the network.
  let networkIsolationSupported: boolean | null = null;

  function resolveInvocation(
    spec: ProbeSpec,
    workDir: string,
  ): ProbeInvocation {
    const language =
      spec.language ?? (spec.source !== undefined ? "javascript" : "shell");

    if (spec.source !== undefined) {
      switch (language) {
        case "javascript": {
          fs.writeFileSync(path.join(workDir, "probe.js"), spec.source, {
            mode: 0o644,
          });
          return { argv: ["node", "probe.js"] };
        }
        case "typescript": {
          fs.writeFileSync(path.join(workDir, "probe.ts"), spec.source, {
            mode: 0o644,
          });
          const nodeMajor = Number(process.versions.node.split(".")[0]);
          if (nodeMajor >= 22) {
            return { argv: ["node", "--experimental-strip-types", "probe.ts"] };
          }
          const tsx = resolveTsx();
          if (tsx) return { argv: ["node", tsx, "probe.ts"] };
          return {
            error:
              "typescript probes need Node 22 or the `tsx` runner; neither is available in this runtime",
          };
        }
        case "python": {
          fs.writeFileSync(path.join(workDir, "probe.py"), spec.source, {
            mode: 0o644,
          });
          return { argv: ["python3", "probe.py"] };
        }
        case "shell": {
          fs.writeFileSync(path.join(workDir, "probe.sh"), spec.source, {
            mode: 0o644,
          });
          return { argv: ["/bin/sh", "probe.sh"] };
        }
        default:
          return { error: `unsupported probe language: ${String(language)}` };
      }
    }

    if (spec.command) {
      return { argv: [spec.command, ...(spec.args ?? [])] };
    }

    return { error: "the probe declares neither a source nor a command" };
  }

  function buildEnv(spec: ProbeSpec, dirs: ProbeDirs): Record<string, string> {
    const env: Record<string, string> = {
      PATH:
        process.env.PATH ??
        "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      HOME: dirs.workspace,
      TMPDIR: dirs.tmpDir,
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      NODE_ENV: "production",
      PYTHONDONTWRITEBYTECODE: "1",
      STAGE7_PROBE: "1",
      STAGE7_PROBE_ID: dirs.probeId ?? "",
      STAGE7_PROBE_WORK_DIR: dirs.workDir,
      STAGE7_PROBE_INPUT_DIR: dirs.inputDir,
      STAGE7_PROBE_OUTPUT_DIR: dirs.outputDir,
    };

    for (const [name, value] of Object.entries(spec.env ?? {})) {
      if (BLOCKED_ENV_PATTERNS.some((pattern) => pattern.test(name))) {
        // The caller's allowlist is a request, not a grant: a name that points
        // at a live store or a credential is dropped whatever the request says.
        logger.warn(
          { probeId: dirs.probeId, envName: name },
          "Blocked an environment name the probe asked for",
        );
        continue;
      }
      env[name] = String(value);
    }

    if (spec.network !== "on") {
      env.HTTP_PROXY = BLACKHOLE_PROXY;
      env.HTTPS_PROXY = BLACKHOLE_PROXY;
      env.http_proxy = BLACKHOLE_PROXY;
      env.https_proxy = BLACKHOLE_PROXY;
      env.NO_PROXY = "";
    }

    return env;
  }

  function resolveNetworkIsolation(): "enforced" | "best-effort" {
    if (networkIsolationSupported === null) {
      networkIsolationSupported = probeNetworkIsolation();
    }
    return networkIsolationSupported ? "enforced" : "best-effort";
  }

  function spawnProbe(
    argv: string[],
    options: SpawnProbeOptions,
  ): Promise<ProbeRunOutput> {
    return new Promise((resolveOutput) => {
      // A network namespace is only entered when the platform can provide one;
      // otherwise the proxy black-hole in the environment is what stands
      // between the probe and the network.
      const finalArgv =
        options.networkIsolation === "enforced"
          ? ["unshare", "--map-root-user", "--net", "--", ...argv]
          : argv;

      let child: ChildProcess;
      try {
        child = spawn(finalArgv[0], finalArgv.slice(1), {
          cwd: options.cwd,
          env: options.env,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        resolveOutput({
          exitCode: null,
          signal: null,
          stdout: "",
          stderr: error instanceof Error ? error.message : String(error),
          timedOut: false,
          truncated: false,
        });
        return;
      }

      const capture = createOutputCapture(child, options.maxOutputBytes);
      let timedOut = false;
      let settled = false;

      const finish = (payload: ProbeRunOutput) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveOutput(payload);
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, options.timeoutMs);

      child.on("error", (error) => {
        finish({
          exitCode: null,
          signal: null,
          stdout: capture.stdout(),
          stderr: capture.stderr() || error.message,
          timedOut,
          truncated: capture.truncated(),
        });
      });

      child.on("close", (code, signal) => {
        finish({
          exitCode: code,
          signal,
          stdout: capture.stdout(),
          stderr: capture.stderr(),
          timedOut,
          truncated: capture.truncated(),
        });
      });
    });
  }

  return { resolveInvocation, buildEnv, resolveNetworkIsolation, spawnProbe };
}

function resolveTsx(): string | null {
  const candidates = [
    // probeProcess.ts lives in adk/probe/; tsx is hoisted at the repo root or
    // in services/tool-executor, so walk up from the adapter directory.
    path.resolve(__dirname, "../../../../../node_modules/tsx/dist/cli.mjs"),
    path.resolve(__dirname, "../../../../node_modules/tsx/dist/cli.mjs"),
    path.resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function probeNetworkIsolation(): boolean {
  try {
    const check = spawnSync(
      "unshare",
      ["--map-root-user", "--net", "--", "true"],
      {
        timeout: 5000,
        stdio: "ignore",
      },
    );
    return check.status === 0;
  } catch {
    return false;
  }
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // The process is already gone.
    }
  }
}

/** Bounded stdout/stderr capture that kills the tree on overflow. */
function createOutputCapture(child: ChildProcess, maxOutputBytes: number) {
  let stdout = "";
  let stderr = "";
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let truncated = false;

  const append = (
    current: string,
    used: number,
    chunk: Buffer,
  ): [string, number] => {
    const bytes = chunk.length;
    if (used + bytes > maxOutputBytes) {
      truncated = true;
      killTree(child);
      return [current, used];
    }
    return [current + chunk.toString("utf8"), used + bytes];
  };

  child.stdout?.on("data", (chunk: Buffer) => {
    [stdout, stdoutBytes] = append(stdout, stdoutBytes, chunk);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    [stderr, stderrBytes] = append(stderr, stderrBytes, chunk);
  });

  return {
    stdout: () => stdout,
    stderr: () => stderr,
    truncated: () => truncated,
  };
}
