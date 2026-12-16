import fs from 'fs';
import path from 'path';
import type { PermissionRequest } from '../../types/mcp-discovery';
import type { PersistedPermissionDecision } from './types';

function pendingRequestsFile(): string {
  return path.join(
    process.env.TOOL_PERMISSION_REQUEST_STORE_DIR || '/tmp/stage7-tool-permissions',
    'pending-requests.json',
  );
}

function permissionDecisionsFile(): string {
  return path.join(path.dirname(pendingRequestsFile()), 'decisions.json');
}

function readPermissionDecisions(): PersistedPermissionDecision[] {
  let contents: string;
  try {
    contents = fs.readFileSync(permissionDecisionsFile(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(`Could not read persisted MCP permission decisions: ${error instanceof Error ? error.message : String(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch (error) {
    throw new Error(`Persisted MCP permission decisions are invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(parsed)) throw new Error('Persisted MCP permission decisions must be an array');
  return parsed.flatMap((item): PersistedPermissionDecision[] => {
    if (
      !item
      || typeof item !== 'object'
      || typeof item.requestId !== 'string'
      || (item.decision !== 'granted' && item.decision !== 'denied')
      || !item.request
      || typeof item.request !== 'object'
    ) return [];
    return [{
      ...item,
      request: {
        ...item.request,
        createdAt: new Date(item.request.createdAt),
        ...(item.request.expiresAt ? { expiresAt: new Date(item.request.expiresAt) } : {}),
      },
      ...(item.grant ? {
        grant: {
          ...item.grant,
          grantedAt: new Date(item.grant.grantedAt),
          ...(item.grant.expiresAt ? { expiresAt: new Date(item.grant.expiresAt) } : {}),
        },
      } : {}),
      ...(item.denial ? { denial: { ...item.denial, deniedAt: new Date(item.denial.deniedAt) } } : {}),
    } as PersistedPermissionDecision];
  });
}

function writePermissionDecision(decision: PersistedPermissionDecision): void {
  const file = permissionDecisionsFile();
  try {
    const decisions = readPermissionDecisions().filter((entry) => entry.requestId !== decision.requestId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporaryFile = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporaryFile, JSON.stringify([...decisions, decision].slice(-1_000)), 'utf8');
    fs.renameSync(temporaryFile, file);
  } catch (error) {
    throw new Error(`Could not persist MCP permission decision: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function getPersistedPermissionDecision(requestId: string): PersistedPermissionDecision | undefined {
  return readPermissionDecisions().find((decision) => decision.requestId === requestId);
}

function readPersistedRequests(): PermissionRequest[] {
  const file = pendingRequestsFile();
  let contents: string;
  try {
    contents = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(`Could not read persisted MCP permission requests: ${error instanceof Error ? error.message : String(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch (error) {
    throw new Error(`Persisted MCP permission requests are invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(parsed)) throw new Error('Persisted MCP permission requests must be an array');
  return parsed.flatMap((item): PermissionRequest[] => {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.candidate || typeof item.candidate !== 'object') {
      return [];
    }
    return [{
      ...item,
      createdAt: new Date(item.createdAt),
      ...(item.expiresAt ? { expiresAt: new Date(item.expiresAt) } : {}),
    } as PermissionRequest];
  });
}

function writePersistedRequests(requests: PermissionRequest[]): void {
  const file = pendingRequestsFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporaryFile = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporaryFile, JSON.stringify(requests), 'utf8');
    fs.renameSync(temporaryFile, file);
  } catch (error) {
    throw new Error(`Could not persist MCP permission requests: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function savePendingRequest(request: PermissionRequest): void {
  const requests = readPersistedRequests().filter((existing) => existing.id !== request.id);
  writePersistedRequests([...requests, request]);
}

export function removePendingRequest(requestId: string): void {
  const requests = readPersistedRequests();
  writePersistedRequests(requests.filter((request) => request.id !== requestId));
}

export { readPersistedRequests, writePermissionDecision };
