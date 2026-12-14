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

export function registerMissionArtifactUploadRoutes(router: Router): void {
  // Attach an artifact to a mission (phase-level or task-level)
  router.post('/:missionId/artifacts', requireMissionInScope(), upload.single('file'), asyncHandler(async (req, res) => {
    const missionId = req.params.missionId as string;
    const { tenantId, owner } = missionScope(req);
    const {
      id,
      name,
      content,
      type,
      mediaType,
      contentEncoding,
      phaseId,
      taskId,
      purpose,
      isDeliverable,
      artifactId,
      version,
      versionOf,
      status,
    } = MissionArtifactUploadSchema.parse(req.body);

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
      const key = buildStorageKey(tenantId, owner, missionId, filename || 'artifact');
      const uploadResult = await Storage.uploadBufferToStorage(key, file.buffer, file.mimetype);
      if (uploadResult.url) {
        const artifactRef = {
          id: id || `artifact-${randomUUID()}`,
          name: filename || 'artifact',
          type: mimeType,
          mediaType: mimeType,
          purpose,
          isDeliverable: isDeliverable === true || isDeliverable === 'true',
          artifactId,
          version,
          versionOf,
          status,
          url: uploadResult.url,
        };
        const result = await attachArtifact(missionId, artifactRef, taskId, phaseId);
        sendAttached(res, artifactRef, result);
        return;
      }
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
  }));
}
