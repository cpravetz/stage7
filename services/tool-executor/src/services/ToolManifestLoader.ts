import fs from 'fs';
import path from 'path';
import type { Tool } from '../types';
import { VENDOR_IDS } from '../types/manifest';
import { isResolvableExecutorKey } from './ExecutorBindings';
import { pluginTestContractSchema } from './AcceptanceTestRunner';
import logger from '../utils/logger';

export interface LoadedTool {
  tool: Tool;
  /** Absolute path of the folder-hosted code file, when the manifest declares one. */
  codeFile?: string;
}

/**
 * A manifest that cannot dispatch the way it claims: an executor key with no
 * in-process binding, or a vendor tool naming a vendor no executor serves.
 * Thrown out of loadAll() so the service fails at boot — the pre-validation
 * behavior was to skip the folder with a warning and break at execution time.
 */
export class ToolManifestValidationError extends Error {
  constructor(toolFolder: string, problems: string[]) {
    super(`Invalid tool manifest in ${toolFolder}: ${problems.join('; ')}`);
    this.name = 'ToolManifestValidationError';
  }
}

/** Folder extensions that carry executable source, mapped to their sandbox language. */
const CODE_FILE_LANGUAGES: Record<string, 'javascript' | 'typescript' | 'python'> = {
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.ts': 'typescript',
  '.py': 'python',
};

export class ToolManifestLoader {
  private rootToolFolders: string[];
  private loadedTools = new Map<string, LoadedTool>();

  constructor(rootToolFolders?: string[]) {
    const defaultRoot = path.join(process.cwd(), 'tools');
    this.rootToolFolders = rootToolFolders || [defaultRoot];
  }

  /** Register an additional root tools folder (e.g. from an ADK assistant). */
  addRootFolder(folder: string): void {
    if (!this.rootToolFolders.includes(folder)) {
      this.rootToolFolders.push(folder);
    }
  }

  loadAll(): LoadedTool[] {
    const results: LoadedTool[] = [];

    for (const root of this.rootToolFolders) {
      try {
        results.push(...this.loadFromRoot(root));
      } catch (err) {
        if (err instanceof ToolManifestValidationError) throw err;
        logger.error({ err: err instanceof Error ? err.message : String(err), dir: root }, 'Failed to scan root tools folder');
      }
    }

    return results;
  }

  private loadFromRoot(root: string): LoadedTool[] {
    const results: LoadedTool[] = [];

    if (!fs.existsSync(root)) {
      logger.warn({ dir: root }, 'Root tools folder does not exist, skipping');
      return results;
    }

    const entries = fs.readdirSync(root, { withFileTypes: true });

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;

      const toolFolder = path.join(root, entry.name);
      try {
        const loaded = this.loadToolFolder(toolFolder);
        if (loaded) {
          results.push(loaded);
        }
      } catch (err) {
        // Validation failures are fatal at boot; structural problems (missing
        // manifest, bad JSON) stay per-folder warnings.
        if (err instanceof ToolManifestValidationError) throw err;
        logger.warn({ toolFolder, err: err instanceof Error ? err.message : String(err) }, 'Failed to load tool folder');
      }
    }

    return results;
  }

  private loadToolFolder(toolFolder: string): LoadedTool | undefined {
    const manifestPath = path.join(toolFolder, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      logger.warn({ toolFolder, missing: 'manifest.json' }, 'Tool folder missing manifest.json, skipping');
      return undefined;
    }

    let parsed: unknown;
    try {
      const raw = fs.readFileSync(manifestPath, 'utf-8');
      parsed = JSON.parse(raw);
    } catch (err) {
      logger.warn({ toolFolder, file: 'manifest.json', err: err instanceof Error ? err.message : String(err) }, 'Failed to parse manifest.json');
      return undefined;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      logger.warn({ toolFolder }, 'Manifest is not a JSON object, skipping');
      return undefined;
    }

    const raw = parsed as Record<string, unknown>;
    const id = raw.id;
    const name = raw.name;
    const type = raw.type;
    const manifest = raw.manifest;

    if (!id || !name || !type || !manifest) {
      logger.warn({ toolFolder }, 'Manifest missing required fields (id, name, type, manifest), skipping');
      return undefined;
    }

    const manifestRecord = manifest as Record<string, unknown>;
    this.validateExecutorBinding(toolFolder, type as string, manifestRecord);

    // Native tools bind in-process and carry no code file. A folder-hosted
    // code tool declares one, and the file must exist at load.
    const declaredCodeFile = typeof manifestRecord.codeFile === 'string' ? manifestRecord.codeFile : undefined;
    let codePath: string | undefined;
    if (declaredCodeFile) {
      codePath = path.join(toolFolder, declaredCodeFile);
      if (!fs.existsSync(codePath)) {
        logger.warn({ toolFolder, codePath }, 'Code file not found for manifest, skipping');
        return undefined;
      }
    } else if (type === 'code') {
      const defaultCodePath = path.join(toolFolder, `${id as string}.js`);
      if (!fs.existsSync(defaultCodePath)) {
        logger.warn({ toolFolder, codePath: defaultCodePath }, 'Code file not found for manifest, skipping');
        return undefined;
      }
      codePath = defaultCodePath;
    }

    // Folder-hosted code: the file's source is inlined as manifest.sourceCode so
    // dispatch needs no special case — folder tools and runtime-built plugins
    // travel the identical sandbox path. `codeFile` stays on the manifest as
    // provenance. An unreadable file fails the boot (the shim-era failure mode
    // was a silent skip that broke at execution time); a missing file stays a
    // skip, pinned by the loader tests.
    let sourceCode: string | undefined;
    if (codePath) {
      const language = CODE_FILE_LANGUAGES[path.extname(codePath).toLowerCase()];
      if (!language) {
        throw new ToolManifestValidationError(toolFolder, [
          `code file '${path.basename(codePath)}' has an unsupported extension; supported: ${Object.keys(CODE_FILE_LANGUAGES).join(', ')}`,
        ]);
      }
      try {
        sourceCode = fs.readFileSync(codePath, 'utf-8');
      } catch (err) {
        throw new ToolManifestValidationError(toolFolder, [
          `code file '${path.basename(codePath)}' exists but could not be read: ${err instanceof Error ? err.message : String(err)}`,
        ]);
      }
      if (!sourceCode.trim()) {
        throw new ToolManifestValidationError(toolFolder, [
          `code file '${path.basename(codePath)}' is empty`,
        ]);
      }
      // The extension wins over a declared language: the sandbox must run the
      // source with the interpreter that can actually parse it.
      manifestRecord.language = language;
      manifestRecord.sourceCode = sourceCode;
      // A folder tool may ship the same acceptance contract PluginGenerator
      // enforces for generated plugins; a malformed one is a boot error, not a
      // silent pass.
      if (manifestRecord.testContract !== undefined) {
        const contract = pluginTestContractSchema.safeParse(manifestRecord.testContract);
        if (!contract.success) {
          throw new ToolManifestValidationError(toolFolder, [
            `manifest.testContract failed validation: ${contract.error.issues.map((issue) => `${issue.path.join('.') || 'contract'} ${issue.message}`).join('; ')}`,
          ]);
        }
      }
    }

    const now = new Date();
    const tool: Tool = {
      id: id as string,
      name: name as string,
      description: (raw.description as string) || '',
      type: type as Tool['type'],
      manifest: codePath
        ? { ...manifestRecord, codeFile: codePath }
        : { ...manifestRecord },
      inputSchema: raw.inputSchema as Record<string, unknown> | undefined,
      outputSchema: raw.outputSchema as Record<string, unknown> | undefined,
      configSchema: raw.configSchema as Record<string, unknown> | undefined,
      createdAt: now,
      updatedAt: now,
      isSkill: raw.isSkill === true,
    };

    this.loadedTools.set(tool.id, { tool, codeFile: codePath });

    return { tool, codeFile: codePath };
  }

  /**
   * Fails the load when the manifest's executor cannot be bound in-process.
   * Native: the `executor` key must name a native executor; a vendor tool must
   * name a served vendor. Mirrors the zod manifest refinements at the folder
   * boundary, where a mistake has to surface before dispatch.
   */
  private validateExecutorBinding(toolFolder: string, type: string, manifestRecord: Record<string, unknown>): void {
    const problems: string[] = [];
    const executor = manifestRecord.executor;
    const vendor = manifestRecord.vendor;

    if (type === 'native') {
      if (typeof executor !== 'string' || !executor) {
        problems.push('type "native" requires manifest.executor to be a valid NativeExecutorKey');
      } else if (!isResolvableExecutorKey(executor)) {
        problems.push(`manifest.executor '${executor}' is not a resolvable native executor key`);
      }
    }

    if (executor === 'vendor' && (typeof vendor !== 'string' || !VENDOR_IDS.includes(vendor as never))) {
      problems.push(`executor "vendor" requires manifest.vendor to be one of: ${VENDOR_IDS.join(', ')}`);
    }

    if (problems.length > 0) {
      throw new ToolManifestValidationError(toolFolder, problems);
    }
  }

  getLoadedTools(): LoadedTool[] {
    return Array.from(this.loadedTools.values());
  }

  getTool(id: string): LoadedTool | undefined {
    return this.loadedTools.get(id);
  }

  hasTool(id: string): boolean {
    return this.loadedTools.has(id);
  }
}
