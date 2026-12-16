import type { Router } from 'express';
import multer from 'multer';
import path from 'path';
import { randomUUID } from 'node:crypto';
import { artifactsService as service } from '../../services/ArtifactsService';
import Storage from '../../services/Storage';
import { asyncHandler } from '@stage7/shared';
import { missionScope, requireMissionInScope } from './scope';
import { MissionArtifactUploadSchema } from './schemas';

const upload = multer();

type AttachResult =
  | { kind: 'task'; updated: any }
  | { kind: 'phase'; updated: any }
  | { kind: 'plan'; plan: any };

async function attachArtifact(
  missionId: string,
  artifact: any,
  taskId?: string,
  phaseId?: string,
): Promise<AttachResult> {
  if (taskId) {
    const existing = await service.getMissionTask(missionId, taskId);
    const artifacts = Array.isArray(existing?.artifacts) ? [...(existing!.artifacts as any[]), artifact] : [artifact];
    const updated = await service.updateMissionTask(missionId, taskId, { artifacts });
    return { kind: 'task', updated };
  }

  if (phaseId) {
    const existing = await service.getMissionPhase(missionId, phaseId);
    const artifacts = Array.isArray(existing?.artifacts) ? [...(existing!.artifacts as any[]), artifact] : [artifact];
    const updated = await service.updateMissionPhase(missionId, phaseId, { artifacts });
    return { kind: 'phase', updated };
  }

  // fallback: append as a mission-level artifact in mission plan storage
  const plan = (await service.getMissionPlan(missionId)) || {};
  const metaArtifacts = Array.isArray((plan as any).artifacts) ? [...(plan as any).artifacts, artifact] : [artifact];
  await service.saveMissionPlan(missionId, { ...(plan as any), artifacts: metaArtifacts });
  return { kind: 'plan', plan: { ...(plan as any), artifacts: metaArtifacts } };
}

function sendAttached(res: any, artifact: any, result: AttachResult): void {
  if (result.kind === 'task') {
    res.status(201).json({ artifact, task: result.updated });
    return;
  }
  if (result.kind === 'phase') {
    res.status(201).json({ artifact, phase: result.updated });
    return;
  }
  res.status(201).json({ artifact, plan: result.plan });
}

function buildStorageKey(
  tenantId: string | undefined,
  owner: string | undefined,
  missionId: string,
  filename: string,
): string {
  const storageFilename = path.basename(filename || 'artifact').replace(/[\\/]/g, '_');
  // The blob key carries the mission's tenant and owner so a local/S3 file is
  // stored under its scope and the guarded /files route can enforce it
  // (multi-tenancy). Segments are path-safe: missionId is checked against the
  // scope above, the rest are derived from server-side fields.
  const scopeSegments = [tenantId, owner]
    .filter((segment): segment is string => typeof segment === 'string' && segment.length > 0)
    .map((segment) => segment.replace(/[^A-Za-z0-9._-]/g, '_'));
  return [
    'tenants',
    ...scopeSegments,
    'missions',
    missionId.replace(/[^A-Za-z0-9._-]/g, '_'),
    `${Date.now()}-${storageFilename}`,
  ].join('/');
}

interface UploadedFileFields {
  id?: string;
  purpose?: unknown;
  isDeliverable?: unknown;
  artifactId?: unknown;
  version?: unknown;
  versionOf?: unknown;
  status?: unknown;
  taskId?: string;
  phaseId?: string;
}

async function sendUploadedFileArtifact(args: {
  file: Express.Multer.File;
  fields: UploadedFileFields;
  missionId: string;
  tenantId: string | undefined;
  owner: string | undefined;
  mimeType: string | undefined;
  filename: string | undefined;
  res: any;
}): Promise<boolean> {
  const { file, fields, missionId, tenantId, owner, mimeType, filename, res } = args;
  const key = buildStorageKey(tenantId, owner, missionId, filename || 'artifact');
  const uploadResult = await Storage.uploadBufferToStorage(key, file.buffer, file.mimetype);
  if (!uploadResult.url) return false;
  const artifactRef = {
    id: fields.id || `artifact-${randomUUID()}`,
    name: filename || 'artifact',
    type: mimeType,
    mediaType: mimeType,
    purpose: fields.purpose,
    isDeliverable: fields.isDeliverable === true || fields.isDeliverable === 'true',
    artifactId: fields.artifactId,
    version: fields.version,
    versionOf: fields.versionOf,
    status: fields.status,
    url: uploadResult.url,
  };
  const result = await attachArtifact(missionId, artifactRef, fields.taskId, fields.phaseId);
  sendAttached(res, artifactRef, result);
  return true;
}

async function handleArtifactUpload(req: any, res: any): Promise<void> {
  const missionId = req.params.missionId as string;
  const { tenantId, owner } = missionScope(req);
  const body = MissionArtifactUploadSchema.parse(req.body);
  const { id, name, content, type, mediaType, contentEncoding, phaseId, taskId } = body;
  const { purpose, isDeliverable, artifactId, version, versionOf, status } = body;
  let artifactContent: unknown = content;
  let mimeType: string | undefined = mediaType || type;
  let encoding: string | undefined = contentEncoding;
  let filename: string | undefined = name;
  if ((req as any).file) {
    const file = (req as any).file as Express.Multer.File;
    artifactContent = file.buffer.toString('base64');
    encoding = 'base64';
    mimeType = file.mimetype || mimeType;
    filename = file.originalname || filename;
    const handled = await sendUploadedFileArtifact({
      file,
      fields: { id, purpose, isDeliverable, artifactId, version, versionOf, status, taskId, phaseId },
      missionId,
      tenantId,
      owner,
      mimeType,
      filename,
      res,
    });
    if (handled) return;
  }
  const artifact = {
    id: id || `artifact-${randomUUID()}`,
    name: filename || 'artifact',
    type: mimeType,
    mediaType: mimeType,
    content: artifactContent,
    contentEncoding: encoding,
    purpose,
    isDeliverable: isDeliverable === true || isDeliverable === 'true',
    artifactId,
    version,
    versionOf,
    status,
  } as any;
  const result = await attachArtifact(missionId, artifact, taskId, phaseId);
  sendAttached(res, artifact, result);
}

export function registerMissionArtifactUploadRoutes(router: Router): void {
  router.post('/:missionId/artifacts', requireMissionInScope(), upload.single('file'), asyncHandler(handleArtifactUpload));
}
