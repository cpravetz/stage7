import { SCRIPTWRITER_GENRE_MARKET_EVALUATOR_USER } from '../src/assistants/scriptwriting';

/**
 * Regression for the OD-25 D1 scope: the genre market evaluator computed a
 * shared per-script roster id (scriptId) but passed it to NEITHER delegate, so
 * the pacing evaluator and scene copilot it called worked on the default cast
 * roster instead of this script's. These tests run the skill's generated
 * sourceCode the way the executor does — the handler's ctx.delegate is bound to
 * the __execute_tool bridge — and assert on the arguments that actually reach
 * the bridge.
 */

function runEvaluator(input: Record<string, unknown>, bridge: (toolId: string, args: unknown) => Promise<unknown>): Promise<unknown> {
  // `return` hands back the source's async IIFE promise — without it the body
  // discards the handler's completion and the assertions race the Skill.
  const runner = new Function(
    '__tool_input',
    '__execute_tool',
    `return ${SCRIPTWRITER_GENRE_MARKET_EVALUATOR_USER.manifest.sourceCode as string}`,
  );
  return runner(input, bridge);
}

describe('scriptwriter-genre-market-evaluator delegation', () => {
  it('passes the per-script scriptId to both delegated evaluators', async () => {
    const bridge = jest.fn(async (_toolId: string, _args: unknown) => ({ success: false, error: 'unavailable in test' }));

    await runEvaluator({ script: 'INT. DINER - NIGHT\n\nANNA\nWe go tonight.', scriptId: 'the-heist' }, bridge);

    expect(bridge).toHaveBeenCalledTimes(2);
    const [pacingCall, copilotCall] = bridge.mock.calls;
    expect(pacingCall[0]).toBe('scriptwriting-narrative-arc-pacing-evaluator');
    expect(pacingCall[1]).toMatchObject({ scriptId: 'the-heist' });
    expect(copilotCall[0]).toBe('scriptwriting-scene-beat-dialogue-copilot');
    expect(copilotCall[1]).toMatchObject({ scriptId: 'the-heist' });
  });

  it('falls back to the shared default roster when the caller sends no scriptId', async () => {
    const bridge = jest.fn(async (_toolId: string, _args: unknown) => ({ success: false, error: 'unavailable in test' }));

    await runEvaluator({ topic: 'A diner that never closes' }, bridge);

    expect(bridge).toHaveBeenCalledTimes(2);
    const [pacingCall, copilotCall] = bridge.mock.calls;
    expect(pacingCall[1]).toMatchObject({ scriptId: 'default' });
    expect(copilotCall[1]).toMatchObject({ scriptId: 'default' });
  });
});
