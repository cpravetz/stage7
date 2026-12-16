import { createExternalActionSkill, createCodeSkill, createDeclarativeCodeSkill } from '../src/data/skills/code-skill-factory'
import { readOnlyAnalyzer, gatedMutator, scheduledWorker, eventWorker } from '../src/adk/presets'

describe('createCodeSkill', () => {
  it('creates a code skill with minimal manifest', () => {
    const skill = createCodeSkill({
      id: 'test-1',
      name: 'Test Skill',
      description: 'A test skill',
      manifest: {
        sourceCode: 'console.log("hello")',
      },
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object', properties: {} },
    })

    expect(skill.id).toBe('test-1')
    expect(skill.type).toBe('code')
    expect(skill.manifest.language).toBe('javascript')
    expect(skill.manifest.entrypoint).toBe('index.js')
    expect(skill.manifest.sourceCode).toBe('console.log("hello")')
  })

  it('preserves custom language and entrypoint', () => {
    const skill = createCodeSkill({
      id: 'test-2',
      name: 'Test Skill',
      description: 'A test skill',
      manifest: {
        language: 'typescript',
        entrypoint: 'main.ts',
        sourceCode: 'console.log("hello")',
      },
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object', properties: {} },
    })

    expect(skill.manifest.language).toBe('typescript')
    expect(skill.manifest.entrypoint).toBe('main.ts')
  })

  it('includes configSchema with credential sources declared inline on properties', () => {
    const skill = createCodeSkill({
      id: 'test-3',
      name: 'Test Skill',
      description: 'A test skill',
      manifest: {
        sourceCode: 'console.log("hello")',
        configSchema: { type: 'object', properties: { apiKey: { type: 'string', envVar: 'MY_API_KEY' } } },
      },
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object', properties: {} },
    })

    expect(skill.manifest.configSchema).toEqual({ type: 'object', properties: { apiKey: { type: 'string', envVar: 'MY_API_KEY' } } })
    expect(skill.manifest.credentialSource).toBeUndefined()
  })

  it('copies extra manifest properties', () => {
    const skill = createCodeSkill({
      id: 'test-4',
      name: 'Test Skill',
      description: 'A test skill',
      manifest: {
        sourceCode: 'console.log("hello")',
        customField: 'custom-value',
        anotherField: 123,
      },
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object', properties: {} },
    })

    expect(skill.manifest.customField).toBe('custom-value')
    expect(skill.manifest.anotherField).toBe(123)
  })
})
