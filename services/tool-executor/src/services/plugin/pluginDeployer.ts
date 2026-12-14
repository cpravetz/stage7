import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { logger } from '@stage7/shared';
import { Tool } from '../../types';
import { ToolRegistry } from '../ToolRegistry';
import {
  generatedPluginSchema,
  pluginValidationSchema,
  safePluginId,
  expectedEntrypoint,
  PLUGIN_DEPLOY_DIR,
  PLUGIN_SYNTAX_CHECK_TIMEOUT_MS,
} from './pluginTypes';
import { pluginTestContractSchema } from '../AcceptanceTestRunner';

export async function deploy(tool: Tool, registry?: ToolRegistry | null): Promise<{ success: boolean; deployPath?: string; error?: string }> {
    let stagingDir: string | undefined;
    try {
      const manifest = tool.manifest as Record<string, unknown>;
      const validation = generatedPluginSchema.safeParse({
        id: tool.id,
        name: tool.name,
        description: tool.description,
        type: tool.type,
        language: manifest?.language,
        entrypoint: manifest?.entrypoint,
        sourceCode: manifest?.sourceCode,
        requirements: manifest?.requirements,
        configSchema: manifest?.configSchema,
        inputs: manifest?.inputs,
        outputs: manifest?.outputs,
      });
      if (!validation.success) {
        return {
          success: false,
          error: `Generated plugin failed validation: ${validation.error.issues.map((issue) => `${issue.path.join('.') || 'plugin'} ${issue.message}`).join('; ')}`,
        };
      }

      const contractValidation = pluginTestContractSchema.safeParse(manifest?.testContract);
      const testValidation = pluginValidationSchema.safeParse(manifest?.validation);
      if (!contractValidation.success
        || !testValidation.success
        || contractValidation.data.cases.length !== testValidation.data.testCount
        || contractValidation.data.cases.length !== testValidation.data.testNames.length
        || contractValidation.data.cases.some((testCase, index) => testCase.name !== testValidation.data.testNames[index])) {
        return {
          success: false,
          error: 'Generated plugin must pass isolated contract tests before deployment',
        };
      }

      const { language, entrypoint, sourceCode } = validation.data;
      const deployRoot = path.resolve(PLUGIN_DEPLOY_DIR);
      const pluginDir = path.resolve(deployRoot, tool.id);
      const relativePluginPath = path.relative(deployRoot, pluginDir);
      if (!relativePluginPath || relativePluginPath.startsWith('..') || path.isAbsolute(relativePluginPath)) {
        return { success: false, error: 'Plugin id resolves outside the deployment directory' };
      }
      if (registry?.get(tool.id) || fs.existsSync(pluginDir)) {
        // A tool that is already registered is live and usable; a new-generation
        // attempt for the same capability must never take it out of service.
        // Report the existing tool so the caller keeps a working capability.
        const live = registry?.get(tool.id);
        if (live) {
          return { success: true, deployPath: fs.existsSync(pluginDir) ? pluginDir : undefined };
        }
        return { success: false, error: `Plugin id '${tool.id}' is already registered or deployed` };
      }

      fs.mkdirSync(deployRoot, { recursive: true });
      stagingDir = fs.mkdtempSync(path.join(deployRoot, '.stage7-plugin-'));
      const sourcePath = path.join(stagingDir, entrypoint);
      fs.writeFileSync(sourcePath, sourceCode, 'utf-8');

      const syntaxCheck = language === 'javascript'
        ? spawnSync(process.execPath, ['--check', sourcePath], {
          encoding: 'utf8',
          timeout: PLUGIN_SYNTAX_CHECK_TIMEOUT_MS,
        })
        : spawnSync(
          process.env.PYTHON_BIN || 'python3',
          ['-c', 'import ast,sys; ast.parse(sys.stdin.read())'],
          {
            encoding: 'utf8',
            input: sourceCode,
            timeout: PLUGIN_SYNTAX_CHECK_TIMEOUT_MS,
          },
        );
      if (syntaxCheck.error || syntaxCheck.status !== 0) {
        const details = syntaxCheck.error?.message
          || syntaxCheck.stderr.trim()
          || `syntax checker exited with status ${String(syntaxCheck.status)}`;
        return { success: false, error: `Generated plugin failed ${language} syntax validation: ${details}` };
      }

      fs.writeFileSync(path.join(stagingDir, 'plugin.json'), JSON.stringify({
        id: tool.id,
        name: tool.name,
        description: tool.description,
        type: tool.type,
        language,
        entrypoint,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema,
        configSchema: manifest?.configSchema,
        testContract: contractValidation.data,
        validation: testValidation.data,
        createdAt: tool.createdAt,
        updatedAt: tool.updatedAt,
      }, null, 2), 'utf-8');

      fs.renameSync(stagingDir, pluginDir);
      stagingDir = undefined;
      if (registry) {
        try {
          registry.register(tool);
          registry.markDeployedPlugin?.(tool.id);
        } catch (error) {
          try {
            fs.rmSync(pluginDir, { recursive: true, force: true });
          } catch (cleanupError) {
            logger.error(
              { toolId: tool.id, error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError) },
              'Failed to remove an unregistered generated plugin',
            );
          }
          throw error;
        }
        logger.info({ toolId: tool.id }, 'Plugin deployed and registered with ToolRegistry');
      } else {
        logger.info({ toolId: tool.id, deployPath: pluginDir }, 'Plugin deployed locally');
      }
      return { success: true, deployPath: pluginDir };
    } catch (err) {
      if (stagingDir && fs.existsSync(stagingDir)) {
        try {
          fs.rmSync(stagingDir, { recursive: true, force: true });
        } catch (cleanupError) {
          logger.error(
            { stagingDir, error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError) },
            'Failed to remove generated plugin staging directory',
          );
        }
      }
      const errorMessage = err instanceof Error ? err.message : String(err);
      logger.error({ error: errorMessage }, 'Plugin deployment failed');
      return { success: false, error: errorMessage };
    }
  }

export function listDeployed(): Array<{ id: string; name: string; deployPath: string; language: string }> {
    if (!fs.existsSync(PLUGIN_DEPLOY_DIR)) {
      return [];
    }

    const plugins: Array<{ id: string; name: string; deployPath: string; language: string }> = [];
    const entries = fs.readdirSync(PLUGIN_DEPLOY_DIR, { withFileTypes: true });

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const manifestPath = path.join(PLUGIN_DEPLOY_DIR, entry.name, 'plugin.json');
      if (!fs.existsSync(manifestPath)) continue;

      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
        if (!safePluginId(manifest.id) || manifest.id !== entry.name) continue;
        plugins.push({
          id: manifest.id,
          name: manifest.name,
          deployPath: path.join(PLUGIN_DEPLOY_DIR, entry.name),
          language: manifest.language || 'javascript',
        });
      } catch {
        // skip invalid manifests
      }
    }

    return plugins;
  }

export function loadDeployed(id: string): Tool | undefined {
    if (!safePluginId(id)) return undefined;
    const manifestPath = path.join(PLUGIN_DEPLOY_DIR, id, 'plugin.json');
    if (!fs.existsSync(manifestPath)) return undefined;

    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
      if (manifest.id !== id) return undefined;
      const entrypoint = expectedEntrypoint(manifest.language);
      if (!entrypoint || manifest.entrypoint !== entrypoint) return undefined;
      const sourceCode = fs.readFileSync(path.join(PLUGIN_DEPLOY_DIR, id, entrypoint), 'utf-8');

      return {
        id: manifest.id,
        name: manifest.name,
        description: manifest.description,
        type: manifest.type || 'code',
        manifest: {
          language: manifest.language,
          entrypoint,
          sourceCode,
          ...manifest,
        },
        inputSchema: manifest.inputSchema || { type: 'object', properties: {} },
        outputSchema: manifest.outputSchema || {},
        createdAt: new Date(manifest.createdAt),
        updatedAt: new Date(manifest.updatedAt),
      };
    } catch {
      return undefined;
    }
  }
