import { spawn } from 'child_process';
import { cleanupAndResolve } from './cleanup';
import type { CallbackBridge } from './callbackBridge';
import type { CodeExecutionResult } from './types';

export const MAX_OUTPUT_BYTES = 10 * 1024 * 1024; // 10 MB max output

/** A resolved spawn target: either a plain interpreter or a wrapped isolated command. */
export interface SandboxCommand {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export interface RunChildProcessParams {
  command: SandboxCommand;
  timeoutMs: number;
  startTime: number;
  sandboxDir: string;
  scriptPath: string;
  bridge?: CallbackBridge;
  cwd?: string;
  /** Language label for the timeout error, e.g. 'JavaScript' or 'Python'. */
  timeoutLabel: string;
  /** Process label for the non-zero-exit error, e.g. 'Node' or 'Python'. */
  exitLabel: string;
}

/**
 * Spawn the sandbox child process and normalize its outcome into a
 * CodeExecutionResult: stdout/stderr are capped at MAX_OUTPUT_BYTES each
 * (exceeding the cap kills the process), a timeout SIGKILLs it and reports
 * the elapsed timeout, and the sandbox directory is cleaned up (reading the
 * store-write/loop sidecars first) on every terminal path.
 */
export function runChildProcess(params: RunChildProcessParams): Promise<CodeExecutionResult> {
  const { command, timeoutMs, startTime, sandboxDir, scriptPath, bridge, cwd, timeoutLabel, exitLabel } = params;
  return new Promise((resolve) => {
    const proc = spawn(command.command, command.args, {
      timeout: timeoutMs,
      cwd,
      env: command.env,
      detached: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;

    proc.stdout?.on('data', (data) => {
      const chunk = data.toString();
      const chunkBytes = Buffer.byteLength(chunk, 'utf8');
      if (stdoutBytes + chunkBytes > MAX_OUTPUT_BYTES) {
        proc.kill('SIGKILL');
        return;
      }
      stdout += chunk;
      stdoutBytes += chunkBytes;
    });

    proc.stderr?.on('data', (data) => {
      const chunk = data.toString();
      const chunkBytes = Buffer.byteLength(chunk, 'utf8');
      if (stderrBytes + chunkBytes > MAX_OUTPUT_BYTES) {
        proc.kill('SIGKILL');
        return;
      }
      stderr += chunk;
      stderrBytes += chunkBytes;
    });

    const timeoutHandle = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {
        // The process may already have exited.
      }
      if (bridge) {
        bridge.close();
      }
      cleanupAndResolve(resolve, sandboxDir, scriptPath, startTime, {
        success: false,
        error: `${timeoutLabel} execution timed out after ${timeoutMs}ms`,
        durationMs: Date.now() - startTime,
      });
    }, timeoutMs);

    proc.on('close', async (code: number | null) => {
      clearTimeout(timeoutHandle);
      if (bridge) {
        await bridge.close();
      }
      if (code === 0) {
        cleanupAndResolve(resolve, sandboxDir, scriptPath, startTime, {
          success: true,
          output: stdout || stderr || 'Execution completed with no output',
          exitCode: code ?? 0,
          durationMs: Date.now() - startTime,
        });
      } else {
        cleanupAndResolve(resolve, sandboxDir, scriptPath, startTime, {
          success: false,
          error: stderr || `${exitLabel} process exited with code ${code}`,
          exitCode: code ?? -1,
          durationMs: Date.now() - startTime,
        });
      }
    });

    proc.on('error', async (err: Error) => {
      clearTimeout(timeoutHandle);
      if (bridge) {
        await bridge.close();
      }
      cleanupAndResolve(resolve, sandboxDir, scriptPath, startTime, {
        success: false,
        error: err.message,
        durationMs: Date.now() - startTime,
      });
    });
  });
}
