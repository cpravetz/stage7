/* global __skill_config, __skill_credentials, createCredentialGetter, hydrateDocument, stampForWrite, recordId, reconcile, currentRunUserId:writable, currentRunTenantId:writable, currentStoreBase:writable, mirrorRepair:writable, defaultAssistantHome, deriveCollection, buildStore, buildEmit, buildDelegate, buildRender, resolveEndpoints, resolveLoopMarker, buildLlm, buildKnowledge, buildChat, repairMirror */

function resolveRunOptions(options) {
  const input = typeof __tool_input !== "undefined" ? __tool_input : {};
  // Prefer the values the caller passes in. The globals are only a fallback for
  // direct in-module use: this file is pulled in with require(), so it has a
  // scope of its own and cannot see the calling script's variables. Reading them
  // here always yielded an empty config, so every Skill silently ran with no
  // settings and no credentials.
  const config =
    options.config ||
    (typeof __skill_config !== "undefined" && __skill_config
      ? __skill_config
      : {});
  const credentials =
    options.credentials ||
    (typeof __skill_credentials !== "undefined" && __skill_credentials
      ? __skill_credentials
      : {});
  // Dry-run harness seam (OD-35 D3): in-process tests inject transports here
  // instead of letting the ports call live services. Every entry is optional —
  // an absent transport keeps that port's production HTTP behavior untouched,
  // so the harness runs the same context() code the sandbox runs.
  const transports =
    options.transports && typeof options.transports === "object"
      ? options.transports
      : null;
  const schemaVersion =
    typeof options.schemaVersion === "number" && options.schemaVersion >= 1
      ? options.schemaVersion
      : 1;
  const hydration =
    options.hydration && typeof options.hydration === "object"
      ? options.hydration
      : {};
  return {
    options: options,
    input: input,
    config: config,
    credentials: credentials,
    transports: transports,
    schemaVersion: schemaVersion,
    hydration: hydration,
  };
}

function resolvePersistence(options) {
  const persistenceEnvVar = options.persistenceEnvVar || "ASSISTANT_HOME";
  // Same resolution rule as the host (tool-executor src/utils/persistenceRoot.ts):
  // explicit env, then the compose volume path, then ~/.stage7, then /tmp as a
  // last resort. In practice CodeExecutor always injects a resolved value, so
  // this fallback only fires for a runtime run outside the executor.
  const baseDir =
    (typeof process !== "undefined" &&
      process.env &&
      (process.env.ASSISTANT_HOME || process.env[persistenceEnvVar])) ||
    defaultAssistantHome();
  const collection = deriveCollection(
    process.env.ASSISTANT_HOME ? "ASSISTANT_HOME" : persistenceEnvVar,
  );
  return {
    persistenceEnvVar: persistenceEnvVar,
    baseDir: baseDir,
    collection: collection,
  };
}

function createRuntimeContext(opts) {
  const options = opts || {};
  // The run's user (OD-25 D1/D2): forwarded on remote skill-store calls so the
  // API scopes persistence to the same user whose home root the host injected.
  currentRunUserId =
    typeof options.userId === "string" && options.userId.trim()
      ? options.userId.trim()
      : null;
  // The run's tenant rides along the same way so a mirrored record never lands
  // in another tenant's scope.
  currentRunTenantId =
    typeof options.tenantId === "string" && options.tenantId.trim()
      ? options.tenantId.trim()
      : null;
  // The mirror target (OD-25 D5 fix 2): a run-configured executor endpoint
  // wins, then the environment's — resolved once so every mirror call in this
  // run addresses the same mount.
  const configuredExecutorUrl =
    typeof options.endpoints?.toolExecutorUrl === "string" &&
    options.endpoints.toolExecutorUrl.trim()
      ? options.endpoints.toolExecutorUrl.trim().replace(/\/+$/, "")
      : null;
  currentStoreBase = configuredExecutorUrl
    ? `${configuredExecutorUrl}/api/skill-store`
    : null;
  const resolved = resolveRunOptions(options);
  const persistence = resolvePersistence(options);
  const env = {
    transports: resolved.transports,
    schemaVersion: resolved.schemaVersion,
    hydration: resolved.hydration,
    baseDir: persistence.baseDir,
    collection: persistence.collection,
    repairInFlight: new Set(),
    lastRepairAt: new Map(),
  };
  // The repair hook mirrorRemoteOutcome calls on a 409 (audit 2 F1). One
  // context is active per process; the assignment makes this context's repair
  // reachable from module scope.
  mirrorRepair = function (key, force) {
    return repairMirror(env, key, force);
  };
  const store = buildStore(env);
  // Harness override (OD-35 D3): when the dry run supplies an in-memory store,
  // its load/save stand in for the file mirror entirely — same call shapes, no
  // I/O. Production runs never set transports.store, so the real implementation
  // above stays the only one they see. Bound through arrows so the mock's own
  // `this` (its record map) survives being called off the store object.
  if (resolved.transports && resolved.transports.store) {
    store.load = (key, defaultValue) => resolved.transports.store.load(key, defaultValue);
    store.save = (key, value) => resolved.transports.store.save(key, value);
  }
  const emit = buildEmit();
  const delegate = buildDelegate(resolved.transports);
  const render = buildRender();
  const endpoints = resolveEndpoints(options, resolved.config);
  const loop = resolveLoopMarker(options);
  const portsEnv = {
    transports: resolved.transports,
    brainUrl: endpoints.brainUrl,
    workerUrl: endpoints.workerUrl,
    toolExecutorUrl: endpoints.toolExecutorUrl,
    assistantId: endpoints.assistantId,
    tenantId: endpoints.tenantId,
    executionId: options.executionId,
    loop: loop,
  };
  const llm = buildLlm(portsEnv);
  const knowledge = buildKnowledge(portsEnv);
  const chat = buildChat(portsEnv);
  return {
    input: resolved.input,
    config: resolved.config,
    credentials: resolved.credentials,
    getCredential: createCredentialGetter(resolved.credentials),
    assistantId: endpoints.assistantId,
    executionId: options.executionId,
    // Verified tenancy (OD-35 D9): the identity the executor threaded in, never
    // a wire value. Skills read this instead of hardcoding a tenant.
    tenant: {
      tenantId: endpoints.tenantId || null,
      userId: currentRunUserId || null,
    },
    store: store,
    emit: emit,
    delegate: delegate,
    tools: { call: delegate },
    llm: llm,
    knowledge: knowledge,
    chat: chat,
    render: render,
    loop: { origin: loop.origin, depth: loop.depth, maxDepth: loop.maxDepth },
  };
}

module.exports = {
  context: createRuntimeContext,
  createRuntimeContext,
  // Exposed for the harness tests and for the executor's hydration parity check;
  // the sandbox itself only ever calls `context`.
  hydrateDocument,
  stampForWrite,
  recordId,
  reconcile,
};
