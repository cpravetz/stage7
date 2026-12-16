/* global postJson, extractJson, schemaViolations, systemPromptFor, unavailable, endpointFrom, LLM_TIMEOUT_MS, REMOTE_TIMEOUT_MS, writeLoopMarker */

  /**
   * The one delegation path: invokes another registered Skill or Tool THROUGH the
   * harness, so retry, self-correction, schema stamping and the nesting-depth
   * guard all apply. `ctx.delegate` and `ctx.tools.call` are the same function;
   * the two names exist because §4.1 shipped `delegate` and §4.2 proposed
   * `tools.call`, and having them behave differently would be the bug.
   */
  function buildDelegate(transports) {
  return async function delegate(toolId, toolInput) {
    // Harness transport first (OD-35 D3): the recording delegate stands in for
    // the executor bridge, so dry runs capture who was called with what.
    if (transports && typeof transports.delegate === "function") {
      return await transports.delegate(toolId, toolInput);
    }
    if (typeof __execute_tool === "function") {
      return await __execute_tool(toolId, toolInput);
    }
    // Module scope: the runtime cannot see the wrapper script's __execute_tool.
    // CodeExecutor publishes the execution-scoped bridge URL globally, so a
    // plain code tool (no compiler to rebind ctx.delegate) still delegates.
    const bridgeUrl = globalThis.__STAGE7_BRIDGE_URL;
    if (bridgeUrl) {
      const res = await fetch(bridgeUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toolId: toolId, input: toolInput }),
      });
      if (!res.ok)
        throw new Error("Tool execution failed: " + (await res.text()));
      return await res.json();
    }
    throw new Error(
      `Tool execution environment does not support delegation to ${toolId}`,
    );
  };
}

  function buildRender() {
  return {
    text(id, title, bodyOrLines) {
      const body = Array.isArray(bodyOrLines)
        ? bodyOrLines.join("\n")
        : String(bodyOrLines);
      return { id, title, kind: "text", body };
    },
    markdown(id, title, bodyOrLines) {
      const body = Array.isArray(bodyOrLines)
        ? bodyOrLines.join("\n")
        : String(bodyOrLines);
      return { id, title, kind: "markdown", body };
    },
    list(id, title, items) {
      const body = (items || []).map((i) => `- ${i}`).join("\n");
      return { id, title, kind: "text", body };
    },
  };
}

function resolveEndpoints(options, config) {
  // Endpoints come from run options first, then the merged config, then the
  // container network defaults. An operator points them at a different host in
  // Skill configuration; the defaults are what docker-compose already provides.
  const endpoints = options.endpoints || {};
  const brainUrl = (
    endpoints.brainUrl ||
    endpointFrom(config, "brainEndpoint", "BRAIN_URL", "http://brain:3100")
  ).replace(/\/+$/, "");
  const workerUrl = (
    endpoints.workerUrl ||
    endpointFrom(
      config,
      "workerEndpoint",
      "WORKER_POOL_URL",
      "http://worker-pool:3200",
    )
  ).replace(/\/+$/, "");
  const toolExecutorUrl = (
    endpoints.toolExecutorUrl ||
    endpointFrom(
      config,
      "toolExecutorEndpoint",
      "TOOL_EXECUTOR_URL",
      "http://tool-executor:3500",
    )
  ).replace(/\/+$/, "");
  const assistantId =
    typeof options.assistantId === "string" ? options.assistantId : "";
  const tenantId = typeof options.tenantId === "string" ? options.tenantId : "";
  return {
    brainUrl: brainUrl,
    workerUrl: workerUrl,
    toolExecutorUrl: toolExecutorUrl,
    assistantId: assistantId,
    tenantId: tenantId,
  };
}

function resolveLoopMarker(options) {
  /* --- Event-loop marker (§8.5) ------------------------------------------- */
  //
  // A Skill subscribed to an event its own run announces re-fires itself. The
  // in-process guard catches that within one dispatch chain; it cannot see a
  // re-fire that arrives on a later tick, from the scheduler or a durable event
  // stream. Every event therefore carries the dispatch chain it belongs to, and
  // the value the sandbox hands back on a write is what lets the executor
  // continue that chain across processes.
  //
  // Declared before `chat` because `chat.notify` names the origin, and written
  // to the sidecar now so the executor still has the marker when a handler exits
  // the process early.
  const loop =
    options.loop && typeof options.loop === "object"
      ? {
          origin:
            typeof options.loop.origin === "string" && options.loop.origin
              ? options.loop.origin
              : options.executionId || "",
          depth: Number.isFinite(options.loop.depth) ? options.loop.depth : 0,
          maxDepth: Number.isFinite(options.loop.maxDepth)
            ? options.loop.maxDepth
            : 3,
        }
      : { origin: options.executionId || "", depth: 0, maxDepth: 3 };
  writeLoopMarker(loop);
  return loop;
}

/* --- ctx.llm (§4.2) ------------------------------------------------------ */
function buildLlm(env) {
  return {
    /**
     * Routes a completion through the stage7 LLM interface (Brain) and holds the
     * reply to `outputSchema`. A reply that does not conform is thrown, not
     * returned, so the harness self-correction protocol (§9) sees a real
     * validation failure instead of a half-typed object the handler has to
     * guess about.
     */
    async generateStructured(prompt, outputSchema) {
      if (typeof prompt !== "string" || !prompt.trim())
        throw new Error("ctx.llm.generateStructured requires a prompt");
      // Harness transport first (OD-35 D3): the scripted reply stands in for
      // the Brain call, same shape, same validation downstream.
      if (env.transports && typeof env.transports.llm === "function") {
        return await env.transports.llm(prompt, outputSchema);
      }
      const payload = await postJson(
        `${env.brainUrl}/api/brain/complete`,
        {
          prompt,
          systemPrompt: systemPromptFor(outputSchema),
          options: { temperature: 0.2, outputFormat: "json" },
          assistantId: env.assistantId || undefined,
          tenantId: env.tenantId || undefined,
          // Join the LLM call to the run it belongs to (OD-35 D8): one id
          // across the executor, the dispatcher, and every ctx port.
          executionId: env.executionId || undefined,
        },
        LLM_TIMEOUT_MS,
      );
      const raw =
        payload && (payload.content || payload.summary || payload.text);
      const parsed =
        typeof raw === "object" && raw !== null
          ? raw
          : extractJson(String(raw || ""));
      if (parsed === null) {
        throw new Error(
          "ctx.llm.generateStructured: the model reply contained no JSON object",
        );
      }
      const issues = schemaViolations(parsed, outputSchema);
      if (issues.length > 0) {
        throw new Error(
          `ctx.llm.generateStructured: reply did not match the requested schema — ${issues.slice(0, 5).join("; ")}`,
        );
      }
      return parsed;
    },
  };
}

  /* --- ctx.knowledge (§4.2) ------------------------------------------------ */
function buildKnowledge(env) {
  return {
    async query(text, queryOpts) {
      if (typeof text !== "string" || !text.trim()) return [];
      // Harness transport first (OD-35 D3): scripted retrieval stands in for
      // the worker call; the returned shape is the port's own.
      if (env.transports && typeof env.transports.knowledge === "function") {
        return await env.transports.knowledge(text, queryOpts || {});
      }
      const topK =
        queryOpts && Number.isFinite(queryOpts.topK) && queryOpts.topK > 0
          ? Math.floor(queryOpts.topK)
          : 5;
      const url =
        `${env.workerUrl}/api/workers/knowledge/search?q=${encodeURIComponent(text)}&topK=${topK}` +
        (env.assistantId ? `&assistantId=${encodeURIComponent(env.assistantId)}` : "") +
        // Correlated to the run (OD-35 D8) so a slow query is traceable to the
        // Skill execution that issued it.
        (env.executionId ? `&executionId=${encodeURIComponent(env.executionId)}` : "");
      try {
        const controller =
          typeof AbortController !== "undefined" ? new AbortController() : null;
        const timer = controller
          ? setTimeout(() => controller.abort(), REMOTE_TIMEOUT_MS * 3)
          : null;
        const res = await fetch(url, {
          headers: env.tenantId ? { "x-stage7-tenant-id": env.tenantId } : {},
          signal: controller ? controller.signal : undefined,
        });
        if (timer) clearTimeout(timer);
        if (!res.ok) return [];
        const body = await res.json();
        const results = body && Array.isArray(body.results) ? body.results : [];
        return results
          .filter(function (r) {
            return r && typeof r.text === "string";
          })
          .map(function (r) {
            return {
              text: r.text,
              source: typeof r.source === "string" ? r.source : "",
            };
          });
      } catch (e) {
        // Retrieval is enrichment, not a precondition: an unreachable store gives
        // the handler no guidance, which is a truthful empty answer.
        return [];
      }
    },
  };
}

  /* --- ctx.chat (§4.2) ----------------------------------------------------- */
  //
  // `notify` reaches the Assistant Chat Window; `ask` does not, and cannot.
  // A clarifying question needs a human answer, and a sandboxed run has no turn
  // to hand one back through — the executor answers synchronously. So `ask`
  // fails loudly with the user-safe reason §4.2 requires rather than hanging the
  // run on a reply that never arrives. Skills that need input validation return
  // `{ success: false, error }` and let §9 escalate.
function buildChat(env) {
  return {
    async ask(question) {
      const err = unavailable("ctx.chat.ask");
      err.message =
        "ctx.chat.ask cannot pause a run for a reply: the Assistant Chat Window cannot answer mid-execution. " +
        `Return { success: false, error } naming the missing input instead. (question was: ${String(question).slice(0, 120)})`;
      throw err;
    },
    async notify(message) {
      const body = typeof message === "string" ? message.trim() : "";
      if (!body) return;
      // Harness transport first (OD-35 D3): notifications are recorded, not sent.
      if (env.transports && typeof env.transports.notify === "function") {
        await env.transports.notify(message);
        return;
      }
      try {
        await postJson(
          `${env.toolExecutorUrl}/api/tool-executor/chat/notifications`,
          {
            message: body,
            assistantId: env.assistantId || undefined,
            executionId: env.executionId,
            tenantId: env.tenantId || undefined,
            origin: env.loop.origin,
          },
          5000,
        );
      } catch (e) {
        // A notification is advisory. Losing one must never fail the work it
        // was reporting on, so the run continues and the run result stands.
      }
    },
  };
}
