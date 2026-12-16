/**
 * Workspace and output-inspection helpers for ProbeExecutor.
 *
 * Owns the destination side of the probe sandbox: creating/removing the
 * disposable workspace, materialising inputs, scanning production roots for
 * writes and checking the probe's stdout against its declared expectation.
 */

import fs from "node:fs";
import path from "node:path";
import { logger } from "@stage7/shared";
import type { ProbeExpectation } from "./types";

/** Writes the probe's inputs into `dir`. Read-only copies get mode 0444. */
export function materialiseInputs(
  files: Record<string, string>,
  dir: string,
  options: { readOnly?: boolean } = {},
): void {
  const readOnly = options.readOnly ?? true;
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content ?? "", { mode: readOnly ? 0o444 : 0o644 });
  }
}

/** Creates and returns a fresh ephemeral workspace under `rootDir`. */
export function createWorkspace(rootDir: string): string {
  fs.mkdirSync(rootDir, { recursive: true });
  return fs.mkdtempSync(path.join(rootDir, "stage7_probe_"));
}

/** Removes a workspace, making read-only fixtures writable first. */
export function removeWorkspace(workspace: string): void {
  try {
    // Fixtures are written 0444, so the tree has to be made writable again
    // before it can be unlinked.
    makeWritable(workspace);
    fs.rmSync(workspace, { recursive: true, force: true });
  } catch (error) {
    logger.warn(
      {
        workspace,
        err: error instanceof Error ? error.message : String(error),
      },
      "Could not remove the probe workspace",
    );
  }
}

function makeWritable(target: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return;
  }
  if (stat.isDirectory()) {
    try {
      fs.chmodSync(target, 0o755);
    } catch {
      // Best effort.
    }
    let entries: string[];
    try {
      entries = fs.readdirSync(target);
    } catch {
      return;
    }
    for (const entry of entries) makeWritable(path.join(target, entry));
    return;
  }
  try {
    fs.chmodSync(target, 0o644);
  } catch {
    // Best effort.
  }
}

/**
 * Finds anything under the production roots that the run wrote to.
 *
 * A file's modification time is the only witness available from outside the
 * probe, and it is enough: a probe that wrote to a live store leaves a file
 * behind with a modification time inside the probe's window.
 */
export function findProductionMutations(
  roots: string[],
  startedAt: number,
): string[] {
  const mutations: string[] = [];
  const threshold = startedAt - 5;
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    scanForMutations(root, threshold, mutations);
  }
  return mutations;
}

function scanForMutations(
  target: string,
  threshold: number,
  found: string[],
): void {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(target);
  } catch {
    return;
  }
  if (stat.isDirectory()) {
    let entries: string[];
    try {
      entries = fs.readdirSync(target);
    } catch {
      return;
    }
    for (const entry of entries) {
      scanForMutations(path.join(target, entry), threshold, found);
    }
    return;
  }
  if (stat.mtimeMs >= threshold) found.push(target);
}

/**
 * Checks the probe's output against what the caller said to expect.
 *
 * A probe that exits zero but prints nothing useful has not demonstrated
 * anything, so the expectation is part of the pass condition rather than a
 * courtesy.
 */
export function validateOutput(
  stdout: string,
  expect?: ProbeExpectation,
): { structured?: unknown; error?: string } {
  if (!expect) return {};
  if (expect.format === "text") return {};

  const text = stdout.trim();
  if (!text) {
    return {
      error: "the probe was expected to print JSON and printed nothing",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      error: `the probe output is not JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const missing = (expect.requiredFields ?? []).filter(
    (field) => readPath(parsed, field) === undefined,
  );
  if (missing.length > 0) {
    return {
      structured: parsed,
      error: `the probe output is missing: ${missing.join(", ")}`,
    };
  }

  return { structured: parsed };
}

function readPath(value: unknown, dotted: string): unknown {
  return dotted.split(".").reduce<unknown>((acc, key) => {
    if (acc === null || acc === undefined) return undefined;
    if (typeof acc !== "object") return undefined;
    return (acc as Record<string, unknown>)[key];
  }, value);
}
