import type { SchemaRecord } from './schema';

/**
 * How a Skill can be invoked (ADK_DEVELOPER_GUIDE.md §8).
 *
 * `cron`/`defaultInput` and `eventSource`/`mapEventToInput` are the documented
 * field names. `cadence` and `on` are the older spellings the shipped triggers
 * already use; both are accepted so a blueprint can migrate a trigger at a time,
 * and the scheduler prefers the documented name when both are present.
 */
export type SkillTrigger =
  | { kind: 'user'; phrase_examples: string[] }
  | { kind: 'schedule'; cron?: string; defaultInput?: Record<string, unknown>; cadence?: string }
  | {
      kind: 'event';
      eventSource?: string;
      mapEventToInput?: (payload: any) => Record<string, unknown>;
      on?: string;
      eventId?: string;
      /**
       * Marks `eventId` as a contract with a producer outside stage7 — a gate
       * scanner, an odds feed, an EHR webhook.
       *
       * Without this the id has to be produced by some Skill in this repo, and
       * the validator rejects it as dead. That is the right default, because
       * most unmatched ids are typos or aspirations. An external producer is a
       * real and legitimate case, but it is a claim someone has to make
       * explicitly: naming the contract turns "prose that can never fire" into
       * "documented, machine-matchable, and checked against the id an external
       * system will actually publish".
       */
      externalEvent?: boolean;
    }
  | { kind: 'data'; condition: string };

export type NativeExecutorKey =
  | 'search'
  | 'weather'
  | 'math'
  | 'files'
  | 'ftp'
  | 'webhook'
  | 'database'
  | 'email'
  | 'vendor'
  | 'data_analysis'
  | 'calendar'
  | 'api_client';

export interface ToolManifest {
  /**
   * Event id this tool emits when it completes; downstream skills subscribe via
   * an event trigger.
   *
   * A list, because one run often changes more than one thing. A coordinator that
   * books an appointment *and* sends the confirmation has two outcomes, and
   * announcing only one leaves the other change with nothing able to react to it.
   * Announcing the run's full set is not a convenience: a Skill that announces one
   * of its two outcomes is asserting the other did not happen.
   */
  emitEvent?: string | string[];
  executor?: NativeExecutorKey;
  /**
   * The external system this Skill integrates with, when it is a named SaaS
   * rather than a generic HTTP endpoint.
   *
   * This was previously declared but never set by any Skill, so an external
   * dependency was only discoverable by grepping handler source for a
   * `process.env` name. Naming the system here is what lets the platform reason
   * about it: a default source for a public system, and a credential shape for
   * a private one.
   */
  vendor?:
    | 'jira'
    | 'confluence'
    | 'slack'
    | 'github'
    | 'workday'
    | 'sap'
    | 'salesforce'
    | 'servicenow'
    | 'google_workspace'
    | 'microsoft_365'
    | 'twilio';
  type?: 'mcp' | 'openapi' | 'code' | 'reasoning' | 'native';
  language?: string;
  sourceCode?: string;
  server?: string;
  urlTemplate?: string;
  actionLabel?: string;
  [key: string]: unknown;
}

export interface Tool {
  id: string;
  name: string;
  description: string;
  type: 'mcp' | 'openapi' | 'code' | 'reasoning' | 'native';
  manifest: ToolManifest;
  inputSchema?: SchemaRecord;
  outputSchema?: SchemaRecord;
  configSchema?: SchemaRecord;
  createdAt: Date;
  updatedAt: Date;
  isSkill?: boolean;
  triggers?: SkillTrigger[];
  reasoningConfig?: Record<string, unknown>;
  externalConfig?: Record<string, unknown>;
  /**
   * Version of this Skill's input, config and output schemas.
   *
   * Stamped onto records on write and used to select hydration adapters on read,
   * so a blueprint deployment can be upgraded without a database migration
   * (ADK_OVERVIEW.md §5).
   */
  schemaVersion?: number;
  /**
   * Whether the runtime must halt for user confirmation before this Skill's
   * handler runs. Set by the author on Skills that act on external systems
   * (ADK_DEVELOPER_GUIDE.md §2.2).
   */
  confirmBeforeSend?: boolean;
  /**
   * What running this Skill does to the world outside its own sandbox (OD-35 D7).
   * `read` and `idempotent-write` runs may be re-attempted after a lost response;
   * `external-side-effect` runs may not — the executor consults the execution
   * receipt before any re-attempt and refuses one whose handler may already have
   * taken effect. Defaults to `external-side-effect`.
   */
  sideEffectClass?: 'read' | 'idempotent-write' | 'external-side-effect';
  domainKnowledge?: string;
  knowledgeIds?: string[];
  actionLabel?: string;
}

export interface ToolRegistry {
  tools: Map<string, Tool>;
}

export interface PluginGenerationRequest {
  description: string;
  /** The capability phrase the agent asked for, when supplied separately from the description. */
  capability?: string;
  requirements?: string[];
  context?: Record<string, unknown>;
}

export interface PluginGenerationResult {
  success: boolean;
  tool?: Tool;
  error?: string;
}
