import { Tool } from '../types'
import { ToolStore } from './ToolStore'
import fs from 'fs'
import path from 'path'

const PLUGIN_DEPLOY_DIR = process.env.PLUGIN_DEPLOY_DIR || '/tmp/stage7-plugins'

export class ToolRegistry {
  private tools: Map<string, Tool> = new Map()
  private store: ToolStore | undefined
  /** Ids whose files this registry deployed, and may therefore remove on unregister. */
  private pluginDirs: Set<string> = new Set()
  /** Retired tool ids that resolve to a kept tool (e.g. file_ops → file_storage). */
  private aliases: Map<string, string> = new Map()

  constructor(store?: ToolStore) {
    this.store = store
  }

  register(tool: Tool): void {
    if (this.tools.has(tool.id)) {
      throw new Error(`Tool with id '${tool.id}' is already registered`)
    }

    this.applyTool(tool)
    this.persist(tool)
  }

  /**
   * Idempotent variant of register(): overwrites an existing entry instead of
   * throwing. Used for hydration and re-registration paths, where a duplicate
   * id is expected rather than exceptional. All lower-order-tool
   * reconciliation behaviour is identical to register().
   */
  registerOrReplace(tool: Tool): void {
    this.applyTool(tool)
    this.persist(tool)
  }

  /**
   * Registers a BUILT-IN default tool: identical semantics to register()
   * (throws on a duplicate id, same lower-order reconciliation) but never
   * written to the store. The store holds runtime tools only, so persisting
   * the ~150 built-ins on every boot would bloat it and let a stale snapshot
   * resurrect a tool that was later deleted from the code.
   */
  registerDefault(tool: Tool): void {
    if (this.tools.has(tool.id)) {
      throw new Error(`Tool with id '${tool.id}' is already registered`)
    }

    this.applyTool(tool)
  }

  private persist(tool: Tool): void {
    if (!this.store) return
    this.store.save(tool)
  }

  private applyTool(tool: Tool): void {
    const lowerOrderToolIds = new Set<string>()
    const lowerOrderToolSources = new Map<string, string>()

    const addLowerOrderTools = (source: Tool): void => {
      const lowerOrderTools = source.manifest?.lowerOrderTools
      if (!Array.isArray(lowerOrderTools)) return

      for (const lowerOrderToolId of lowerOrderTools) {
        if (typeof lowerOrderToolId !== 'string') continue
        lowerOrderToolIds.add(lowerOrderToolId)
        if (!lowerOrderToolSources.has(lowerOrderToolId)) {
          lowerOrderToolSources.set(lowerOrderToolId, source.id)
        }
      }
    }

    this.list().forEach(addLowerOrderTools)
    addLowerOrderTools(tool)

    for (const lowerOrderToolId of lowerOrderToolIds) {
      const candidate = lowerOrderToolId === tool.id
        ? tool
        : this.tools.get(lowerOrderToolId)
      if (candidate?.isSkill !== true) continue

      const referencedBy = lowerOrderToolSources.get(lowerOrderToolId)
      throw new Error(
        `Registration conflict: tool '${lowerOrderToolId}' is declared as a lower-order tool ` +
        `(referenced in ${referencedBy}'s lowerOrderTools) but is also marked isSkill:true. ` +
        `Lower-order tools must be isSkill:false.`
      )
    }

    for (const lowerOrderToolId of lowerOrderToolIds) {
      const registeredTool = this.tools.get(lowerOrderToolId)
      if (registeredTool) registeredTool.isSkill = false
    }
    if (lowerOrderToolIds.has(tool.id)) tool.isSkill = false

    this.tools.set(tool.id, tool)
  }

  /** Records that this registry deployed `id` as a plugin directory (so it may remove it). */
  markDeployedPlugin(id: string): void {
    this.pluginDirs.add(id)
  }

  /**
   * Resolves a retired tool id to a registered tool. `get(aliasId)` returns the
   * target; the alias itself never appears in list() and is not persisted.
   */
  registerAlias(aliasId: string, targetId: string): void {
    if (!this.tools.has(targetId)) {
      throw new Error(`Cannot alias '${aliasId}' to unregistered tool '${targetId}'`)
    }
    this.aliases.set(aliasId, targetId)
  }

  unregister(id: string): boolean {
    // A direct registration shadows its alias (get() checks tools first), so
    // removal must too: unregister the real tool and leave the alias intact
    // for the next lookup. The alias entry is removed only when no tool
    // shadows it.
    if (this.tools.delete(id)) {
      if (this.store) {
        this.store.remove(id)
      }
      if (this.pluginDirs.has(id)) {
        // Only a plugin this registry deployed may have its files removed. A built-in
        // or skill tool that happens to share an id with a plugin directory name must
        // not delete someone else's plugin.
        this.pluginDirs.delete(id)
        try {
          const pluginDir = path.resolve(PLUGIN_DEPLOY_DIR, id)
          fs.rmSync(pluginDir, { recursive: true, force: true })
        } catch {
          // Best-effort undeploy; a missing directory is not a deletion failure.
        }
      }
      return true
    }
    return this.aliases.delete(id)
  }

  get(id: string): Tool | undefined {
    const direct = this.tools.get(id)
    if (direct) return direct
    const targetId = this.aliases.get(id)
    return targetId ? this.tools.get(targetId) : undefined
  }

  list(): Tool[] {
    return Array.from(this.tools.values())
  }

  findByType(type: string): Tool[] {
    return this.list().filter((tool) => tool.type === type)
  }

  getMap(): Map<string, Tool> {
    return this.tools
  }
}
