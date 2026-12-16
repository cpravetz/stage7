import fs from 'fs';
import { mintVaultToken } from './authPrelude';
import { createCallbackBridge } from './callbackBridge';
import type { CallbackBridge } from './callbackBridge';
import { cleanupAndResolve } from './cleanup';
import { isolatedCommand } from './isolatedCommand';
import { buildPythonPrelude, pythonBridgeCode } from './pythonPrelude';
import { runChildProcess } from './processRunner';
import { applyCredentialEnv, applyPersistenceEnv } from './sandboxEnv';
import type { NamedCredentialSource } from '../../services/CredentialProvider';
import type { CodeExecutionOptions, CodeExecutionResult } from './types';

/** Run Python code in a child-process sandbox (see CodeExecutor). */
export async function executePython(
  options: CodeExecutionOptions,
  timeoutMs: number,
  startTime: number,
  resolvedCreds: Record<string, string | undefined>,
  sourceMappings: NamedCredentialSource[],
): Promise<CodeExecutionResult> {
  const sandboxDir = fs.mkdtempSync('/tmp/py_sandbox_');
  const scriptPath = `${sandboxDir}/main.py`;
  const pythonBin = process.env.PYTHON_BIN || 'python3';

  return new Promise((resolve) => {
    void (async () => {
      let bridge: CallbackBridge | undefined;
      if (options.executorCallback) {
        bridge = await createCallbackBridge(options.executorCallback);
      }

      const bridgeUrl = bridge?.url ?? '';
      const hasBridge = !!bridge;

      try {
        const vaultToken = await mintVaultToken();
        const wrapped = buildPythonPrelude({ options, resolvedCreds, sourceMappings, vaultToken });

        if (hasBridge) {
          fs.writeFileSync(scriptPath, pythonBridgeCode(bridgeUrl) + wrapped);
        } else {
          fs.writeFileSync(scriptPath, wrapped);
        }

        const env: Record<string, string | undefined> = {
          ...process.env,
          PYTHONDONTWRITEBYTECODE: '1',
          PYTHONUNBUFFERED: '1',
          HOME: sandboxDir,
          PATH: process.env.PATH || '/usr/bin:/bin',
        };

        if (options.persistenceEnvVar) {
          applyPersistenceEnv(env, options.persistenceEnvVar, options.runtime?.userId);
        }

        applyCredentialEnv(env, resolvedCreds, sourceMappings);

        const command = options.isolated
          ? isolatedCommand(pythonBin, [scriptPath], sandboxDir)
          : { command: pythonBin, args: [scriptPath], env };
        const result = await runChildProcess({
          command,
          timeoutMs,
          startTime,
          sandboxDir,
          scriptPath,
          bridge,
          cwd: options.isolated ? undefined : sandboxDir,
          timeoutLabel: 'Python',
          exitLabel: 'Python',
        });
        resolve(result);
      } catch (err) {
        if (bridge) {
          await bridge.close();
        }
        cleanupAndResolve(resolve, sandboxDir, scriptPath, startTime, {
          success: false,
          error: err instanceof Error ? err.message : String(err),
          durationMs: Date.now() - startTime,
        });
      }
    })();
  });
}
