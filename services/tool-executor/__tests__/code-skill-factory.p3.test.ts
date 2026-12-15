import { createExternalActionSkill, createCodeSkill, createDeclarativeCodeSkill } from '../src/data/skills/code-skill-factory'
import { readOnlyAnalyzer, gatedMutator, scheduledWorker, eventWorker } from '../src/adk/presets'

describe('createExternalActionSkill (part 3)', () => {
  const baseOptions = {
    id: 'ext-1',
    name: 'External Action',
    description: 'Calls an external API',
    system: 'test-system',
    action: 'test-action',
  }
  describe('structured output', () => {
    it('returns structured result with all required fields', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
      })

      const source = skill.manifest.sourceCode as string
      expect(source).toContain('success: false')
      expect(source).toContain('error: null')
      expect(source).toContain('system:')
      expect(source).toContain('action:')
      expect(source).toContain('request: null')
      expect(source).toContain('response: null')
      expect(source).toContain('error: null')
    })

    it('includes request details in result', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
      })

      const source = skill.manifest.sourceCode as string
      expect(source).toContain('result.request = { input: input, endpoint: resolvedEndpoint, method:')
      expect(source).toContain('headers: redactedHeaders')
    })

    it('includes response details in result on success', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
      })

      const source = skill.manifest.sourceCode as string
      expect(source).toContain('result.response = { status: res.status, data: responseData }')
    })

    it('includes error details in result on failure', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
      })

      const source = skill.manifest.sourceCode as string
      expect(source).toContain('result.error = err instanceof Error ? err.message : String(err)')
    })
  })
  describe('dry-run behavior', () => {
    it('returns early with not-connected result when no endpoint resolved', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { method: 'POST' },
      })

      const source = skill.manifest.sourceCode as string
      expect(source).toContain('if (!resolvedEndpoint) {')
      expect(source).toContain('result.success = false')
      expect(source).toContain('result.success = false')
      expect(source).toContain('result.error = "Not connected: required endpoint is not configured"')
      expect(source).toContain('return result')
    })

    it('does not make fetch call in dry-run mode', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { method: 'POST' },
      })

      const source = skill.manifest.sourceCode as string
      const dryRunSection = source.split('if (!resolvedEndpoint) {')[1].split('return result;')[0]
      expect(dryRunSection).not.toContain('fetch(')
    })
  })
  describe('the approval gate is author-set', () => {
    // The author declares `confirmBeforeSend` on Skills that act on external
    // systems; the factory carries it straight through.
    const readOnly = { ...baseOptions, action: 'analyze-anything' };

    it('gates a Skill the author marks confirmBeforeSend and leaves the rest open', () => {
      const gated = createExternalActionSkill({ ...readOnly, confirmBeforeSend: true });
      expect(gated.confirmBeforeSend).toBe(true);
      const ungated = createExternalActionSkill({ ...readOnly });
      expect(ungated.confirmBeforeSend).toBeUndefined();
    });

    it('carries confirmBeforeSend through to the built Skill', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        action: 'publish-thing',
        confirmBeforeSend: true,
      });
      expect(skill.confirmBeforeSend).toBe(true);
    });
  });
  describe('configSchema and custom manifest properties', () => {
    it('includes configSchema in manifest', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
        configSchema: { type: 'object', properties: { apiKey: { type: 'string' }, timeout: { type: 'number' } } },
      })

      expect(skill.manifest.configSchema).toEqual({ type: 'object', properties: { apiKey: { type: 'string' }, timeout: { type: 'number' } } })
    })

    it('includes system and action in manifest', () => {
      const skill = createExternalActionSkill({
        ...baseOptions,
        endpoint: { url: 'https://api.example.com', method: 'POST' },
      })

      expect(skill.manifest.system).toBe('test-system')
      expect(skill.manifest.action).toBe('test-action')
    })
  })
});
