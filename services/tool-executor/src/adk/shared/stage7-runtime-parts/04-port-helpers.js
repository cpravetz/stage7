/* ------------------------------------------------------------------------- */
/* Ports that need the host (§4.2)                                           */
/* ------------------------------------------------------------------------- */

function unavailable(capability) {
  return new Error(capability + " is not available in this runtime");
}

function endpointFrom(config, key, envVar, fallback) {
  const configured =
    config && typeof config[key] === "string" && config[key].trim()
      ? config[key].trim()
      : "";
  if (configured) return configured;
  const fromEnv =
    process.env && process.env[envVar]
      ? String(process.env[envVar]).trim()
      : "";
  return fromEnv || fallback;
}

async function postJson(url, body, timeoutMs) {
  const controller =
    typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), timeoutMs)
    : null;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller ? controller.signal : undefined,
    });
    const text = await res.text().catch(() => "");
    if (!res.ok) {
      const detail = text ? text.slice(0, 300) : "";
      throw new Error(
        `Request to ${url} failed (HTTP ${res.status})${detail ? ": " + detail : ""}`,
      );
    }
    return text ? JSON.parse(text) : null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Pulls the first JSON object out of an LLM reply that may be fenced or chatty. */
function extractJson(text) {
  if (typeof text !== "string") return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : text;
  try {
    return JSON.parse(candidate);
  } catch (e) {
    // fall through to brace scanning
  }
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch (e) {
    return null;
  }
}

/** A minimal JSON-Schema check so `generateStructured` can refuse a bad reply. */
function schemaViolations(value, schema, at) {
  const where = at || "$";
  if (!schema || typeof schema !== "object") return [];
  const issues = [];
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return [`${where}: expected object`];
    for (const key of schema.required || []) {
      if (!(key in value)) issues.push(`${where}.${key}: required`);
    }
    const props = schema.properties || {};
    for (const key of Object.keys(props)) {
      if (value[key] === undefined) continue;
      issues.push.apply(
        issues,
        schemaViolations(value[key], props[key], `${where}.${key}`),
      );
    }
  } else if (schema.type === "array") {
    if (!Array.isArray(value)) return [`${where}: expected array`];
    if (schema.items) {
      value.forEach(function (item, index) {
        issues.push.apply(
          issues,
          schemaViolations(item, schema.items, `${where}[${index}]`),
        );
      });
    }
  } else if (schema.type === "string") {
    if (typeof value !== "string") issues.push(`${where}: expected string`);
    else if (Array.isArray(schema.enum) && schema.enum.indexOf(value) < 0)
      issues.push(`${where}: expected one of ${schema.enum.join(", ")}`);
  } else if (schema.type === "number" || schema.type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value))
      issues.push(`${where}: expected number`);
    else if (schema.type === "integer" && !Number.isInteger(value))
      issues.push(`${where}: expected integer`);
  } else if (schema.type === "boolean") {
    if (typeof value !== "boolean") issues.push(`${where}: expected boolean`);
  }
  return issues;
}

function systemPromptFor(schema) {
  return (
    "Reply with a single JSON object and nothing else. It must conform to this JSON Schema:\n" +
    JSON.stringify(schema) +
    "\nDo not wrap the JSON in prose or markdown fences."
  );
}

function createCredentialGetter(credentials) {
  /**
   * Resolve one declared credential, or undefined when it is not configured.
   * Handlers should treat undefined as "not connected" and say so, not guess.
   */
  return function getCredential(logicalKey) {
    const value = credentials[logicalKey];
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };
}
