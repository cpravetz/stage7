import type { Router } from 'express';
import { artifactsService as service } from '../../services/ArtifactsService';
import { asyncHandler } from '@stage7/shared';
import { missionScope, requireMissionInScope } from './scope';
import { deriveEventsFromMissionState, sanitizeMissionEventForConversation } from './eventUtils';

export function registerMissionEventReadRoutes(router: Router): void {
  router.get('/:missionId/events', requireMissionInScope(), asyncHandler(async (req, res) => {
    const missionId = req.params.missionId as string;
    const { tenantId, owner } = missionScope(req);
    let events = await service.listMissionEvents(missionId, { omitAmendmentPlan: true });
    const storedKeys = new Set(events.map((e: any) => `${e.type}|${e.data?.phaseId || ''}|${e.data?.taskId || ''}`));
    const state = await service.getMissionState(missionId, tenantId, owner);
    if (events.length === 0) {
      events = deriveEventsFromMissionState(state);
    } else {
      const derived = deriveEventsFromMissionState(state);
      const missing = derived.filter((d: any) => !storedKeys.has(`${d.type}|${d.data?.phaseId || ''}|${d.data?.taskId || ''}`));
      events = [...events, ...missing];
    }
    // Agent reasoning, raw tool manifests and execution receipts are internal
    // state, not conversation: they are stripped from everything the feed shows.
    res.json({ events: events.map(sanitizeMissionEventForConversation) });
  }));
}

export function registerMissionEventWriteRoutes(router: Router): void {
  router.post('/:missionId/events', requireMissionInScope(), asyncHandler(async (req, res) => {
    const incoming = req.body;
    if (incoming?.type === 'phase_plan_amended' && incoming.data && typeof incoming.data === 'object' && !Array.isArray(incoming.data)) {
      const { plan, ...data } = incoming.data;
      const event = await service.appendMissionEvent(req.params.missionId as string, { ...incoming, data });
      res.status(201).json(plan === undefined ? event : { ...event, data: { ...event.data, plan } });
      return;
    }
    const event = await service.appendMissionEvent(req.params.missionId as string, incoming);
    res.status(201).json(event);
  }));
}
