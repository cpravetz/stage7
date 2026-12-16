import fs from 'fs';
import path from 'path';
import { mintVaultToken, readAuthPreludeSource } from './authPrelude';
import { createCallbackBridge } from './callbackBridge';
import type { CallbackBridge } from './callbackBridge';
import { cleanupAndResolve } from './cleanup';
import { isolatedCommand } from './isolatedCommand';
import { buildJavaScriptPrelude, javascriptBridgeCode } from './javascriptPrelude';
import { runChildProcess } from './processRunner';
import { applyCredentialEnv, applyPersistenceEnv } from './sandboxEnv';
import type { NamedCredentialSource } from '../../services/CredentialProvider';
import type { CodeExecutionOptions, CodeExecutionResult } from './types';

/** Run JavaScript/TypeScript code in a child-process sandbox (see CodeExecutor). */
export async function executeJavaScript(
  options: CodeExecutionOptions,
  timeoutMs: number,
  startTime: number,
  resolvedCreds: Record<string, string | undefined>,
  sourceMappings: NamedCredentialSource[],
): Promise<CodeExecutionResult> {
  const sandboxDir = fs.mkdtempSync('/tmp/js_sandbox_');
  const scriptPath = `${sandboxDir}/main.js`;

  // The prelude's auth logic is read verbatim from the real module file — the
  // same pattern as the stage7-runtime.js copy below. Generated tools call
  // `__resolveAuth`, so a missing module fails the run instead of silently
  // producing a script where it is undefined.
  const authPrelude = readAuthPreludeSource();
  if (!authPrelude) {
    return {
      success: false,
      error: 'Sandbox auth module stage7-auth.js is missing; code tools rely on its __resolveAuth. Rebuild tool-executor so copy-runtime-assets.js restores it.',
      durationMs: Date.now() - startTime,
    };
  }

    // Copy stage7-runtime into sandboxDir so skills can require('stage7-runtime')
    try {
      const runtimeJsSrc = path.resolve(__dirname, '../../adk/shared/stage7-runtime.js');
      if (fs.existsSync(runtimeJsSrc)) {
        fs.copyFileSync(runtimeJsSrc, `${sandboxDir}/stage7-runtime.js`);
      }
    } catch (_) {
      // Best effort runtime copy
    }

  const sourceMapJson = JSON.stringify(sourceMappings);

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
        const prelude = buildJavaScriptPrelude({ options, resolvedCreds, sourceMapJson, vaultToken, authPrelude });
        const wrapped = prelude;

        if (hasBridge) {
          fs.writeFileSync(scriptPath, javascriptBridgeCode(bridgeUrl) + wrapped);
        } else {
          fs.writeFileSync(scriptPath, wrapped);
        }
        // Debug: keep the last generated script for inspection when it fails.
        try {
          fs.writeFileSync('/tmp/stage7_last_generated.js', wrapped);
        } catch { /* best-effort debug artifact — never block execution */ }

        const env: Record<string, string | undefined> = {
          ...process.env,
          NODE_ENV: 'production',
          HOME: sandboxDir,
          PATH: process.env.PATH || '/usr/bin:/bin',
          STAGE7_SANDBOX_DIR: sandboxDir,
        };

        if (options.persistenceEnvVar) {
          applyPersistenceEnv(env, options.persistenceEnvVar, options.runtime?.userId);
        }

        applyCredentialEnv(env, resolvedCreds, sourceMappings);

        const command = options.isolated
          ? isolatedCommand(process.execPath, [scriptPath], sandboxDir)
          : { command: 'node', args: [scriptPath], env };
        const result = await runChildProcess({
          command,
          timeoutMs,
          startTime,
          sandboxDir,
          scriptPath,
          bridge,
          cwd: options.isolated ? undefined : sandboxDir,
          timeoutLabel: 'JavaScript',
          exitLabel: 'Node',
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
