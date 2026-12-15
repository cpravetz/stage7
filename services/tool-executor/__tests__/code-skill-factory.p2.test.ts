import { createExternalActionSkill, createCodeSkill, createDeclarativeCodeSkill } from '../src/data/skills/code-skill-factory'
import { readOnlyAnalyzer, gatedMutator, scheduledWorker, eventWorker } from '../src/adk/presets'

describe('authoring presets (OD-35 D1)', () => {
  // Two Tools built moments apart differ only in their timestamps; strip them
  // so structural equivalence is about everything the author and the runtime see.
  function withoutTimestamps(tool: any) {
    const { createdAt, updatedAt, ...rest } = tool
    expect(createdAt).toBeInstanceOf(Date)
    expect(updatedAt).toBeInstanceOf(Date)
    return rest
  }

  // An explicit `confirmBeforeSend: false` and an omitted one are the same gate
  // (`gateOf` reads `=== true`); the preset writes the decision down instead of
  // leaving it to omission. Strip the flag and compare the gate outcome instead.
  function gateNormalized(tool: any) {
    const { confirmBeforeSend, ...rest } = withoutTimestamps(tool)
    return { rest, gated: confirmBeforeSend === true }
  }

  const handler = async (input: any) => ({ analyzed: input })
  const base = {
    id: 'preset-test',
    name: 'Preset Test',
    description: 'Structural equivalence fixture',
    inputSchema: { type: 'object', properties: {} },
    outputSchema: { type: 'object', properties: {} },
    isSkill: true,
    handler,
  }

  it('readOnlyAnalyzer produces the hand-written ungated equivalent', () => {
    const preset = gateNormalized(readOnlyAnalyzer({ ...base }))
    const handwritten = gateNormalized(createDeclarativeCodeSkill({ ...base }))
    expect(preset.rest).toEqual(handwritten.rest)
    expect(preset.gated).toBe(false)
    expect(handwritten.gated).toBe(false)
  })

  it('gatedMutator produces the hand-written gated equivalent and wins over a conflicting flag', () => {
    const preset = gatedMutator({ ...base })
    const handwritten = createDeclarativeCodeSkill({ ...base, confirmBeforeSend: true })
    expect(withoutTimestamps(preset)).toEqual(withoutTimestamps(handwritten))
    // The preset is the reviewed claim: an author passing confirmBeforeSend: false
    // to a mutator still gets a gated Skill.
    const overridden = gatedMutator({ ...base, confirmBeforeSend: false })
    expect(overridden.confirmBeforeSend).toBe(true)
  })

  it('scheduledWorker produces the hand-written schedule-trigger equivalent', () => {
    const preset = scheduledWorker({ ...base, schedule: { cron: '*/5 * * * *' } })
    const handwritten = createDeclarativeCodeSkill({
      ...base,
      triggers: [{ kind: 'schedule', cron: '*/5 * * * *' }],
    })
    expect(withoutTimestamps(preset)).toEqual(withoutTimestamps(handwritten))
  })

  it('eventWorker produces the hand-written event-trigger equivalent', () => {
    const preset = eventWorker({ ...base, eventId: 'career.some-skill.completed', on: 'a resume was screened' })
    const handwritten = createDeclarativeCodeSkill({
      ...base,
      triggers: [{ kind: 'event', eventId: 'career.some-skill.completed', on: 'a resume was screened' }],
    })
    expect(withoutTimestamps(preset)).toEqual(withoutTimestamps(handwritten))
  })
})
