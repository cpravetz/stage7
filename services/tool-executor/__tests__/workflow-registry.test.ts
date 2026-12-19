import express from 'express';
import request from 'supertest';
import { findAssistantWorkflow } from '../src/adk/workflowRegistry';
import { allWorkflows } from '../src/data/skills';

/**
 * OD-46 Part 4: the assistant-skills endpoint resolves through the workflow
 * registry — keyed by assistant id once at workflow-load time, replacing the
 * hardcoded 21-entry import list and engagementToWorkflowAssistant map in
 * index.ts (a Folder Rule violation, ADK_OVERVIEW.md §2.1). These tests pin
 * the resolution contract: canonical ids, the folder-declared alias ids
 * (songwriter, scriptwriter), case-insensitivity, and 404 for unknown ids.
 */

function makeApp() {
  const app = express();
  app.get('/api/tool-executor/assistants/:assistantId/skills', (req, res) => {
    const workflow = findAssistantWorkflow(req.params.assistantId);
    if (!workflow) {
      return res.status(404).json({ error: `Assistant not found: ${req.params.assistantId}` });
    }
    return res.json({ skills: workflow.skills });
  });
  return app;
}

describe('workflow registry (assistant-skills endpoint resolution)', () => {
  it('resolves every workflow in the aggregate by its canonical id', () => {
    for (const workflow of allWorkflows) {
      const resolved = findAssistantWorkflow(workflow.assistant);
      expect(resolved).toBe(workflow);
    }
  });

  it('resolves the folder-declared alias ids to the right workflows', () => {
    // worker-pool's spellings: songwriter, scriptwriter
    expect(findAssistantWorkflow('songwriter')?.assistant).toBe('Songwriting');
    expect(findAssistantWorkflow('scriptwriter')?.assistant).toBe('Scriptwriting');
  });

  it('is case-insensitive and ignores surrounding whitespace', () => {
    expect(findAssistantWorkflow('Career')?.assistant).toBe('Career');
    expect(findAssistantWorkflow('  CAREER  ')?.assistant).toBe('Career');
    expect(findAssistantWorkflow('SongWriter')?.assistant).toBe('Songwriting');
  });

  it('returns undefined for an unknown assistant id', () => {
    expect(findAssistantWorkflow('nonexistent')).toBeUndefined();
  });

  it('answers the endpoint with the workflow skills for a canonical id', async () => {
    const res = await request(makeApp()).get('/api/tool-executor/assistants/career/skills');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.skills)).toBe(true);
    const careerWorkflow = allWorkflows.find((w) => w.assistant === 'Career');
    // Compare ids, not deep objects: the HTTP round-trip JSON-serializes the
    // payload (Date → string, undefined keys dropped), so object equality
    // against the in-memory workflow cannot hold.
    expect(res.body.skills.map((s: { id: string }) => s.id))
      .toEqual(careerWorkflow?.skills.map((s) => s.id));
  });

  it('answers the endpoint with the workflow skills for an alias id', async () => {
    const res = await request(makeApp()).get('/api/tool-executor/assistants/songwriter/skills');
    expect(res.status).toBe(200);
    const songwritingWorkflow = allWorkflows.find((w) => w.assistant === 'Songwriting');
    expect(res.body.skills.map((s: { id: string }) => s.id))
      .toEqual(songwritingWorkflow?.skills.map((s) => s.id));
  });

  it('answers 404 for an unknown assistant id', async () => {
    const res = await request(makeApp()).get('/api/tool-executor/assistants/nonexistent/skills');
    expect(res.status).toBe(404);
    expect(res.body.error).toContain('nonexistent');
  });
});
