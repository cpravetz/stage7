import { ToolExecutor } from '../src/services/ToolExecutor';
import { Tool } from '../src/types';
import { validateAgainstOutputSchema } from '../src/utils/schemaValidator';
import { INVESTMENT_MARKET_DATA } from '../src/assistants/investment/skills/investment-market-data';
import { PORTFOLIO_RISK_ADVISORY } from '../src/assistants/investment/skills/portfolio-risk-advisory';
import { RESEARCH_PLANNING } from '../src/assistants/investment/skills/research-planning';
import { BILL_PAY_REBALANCING } from '../src/assistants/investment/skills/bill-pay-rebalancing';
import { assertPresentClean as assertPresentCleanShared, type PresentBlock } from './helpers/presentAssertions';

interface SkillResult {
  success?: boolean;
  status?: string;
  error?: string | null;
  data?: Record<string, unknown> | null;
  present?: PresentBlock[];
}

const INVESTMENT_SKILLS: Tool[] = [INVESTMENT_MARKET_DATA, PORTFOLIO_RISK_ADVISORY, RESEARCH_PLANNING, BILL_PAY_REBALANCING];

const fs = require('fs');
const os = require('os');
const path = require('path');

// Every investment skill resolves its store from process.env.INVESTMENT_HOME
// (default /tmp/investment) inside the spawned child. Point the whole file at a
// unique temp dir so concurrent jest workers cannot read or clobber each other's
// state through the shared default path.
const priorInvestmentHome = process.env.INVESTMENT_HOME;
let investmentHome: string;

beforeAll(() => {
  investmentHome = fs.mkdtempSync(path.join(os.tmpdir(), 'investment-skills-home-'));
  process.env.INVESTMENT_HOME = investmentHome;
});

afterAll(() => {
  if (priorInvestmentHome === undefined) delete process.env.INVESTMENT_HOME;
  else process.env.INVESTMENT_HOME = priorInvestmentHome;
  try {
    fs.rmSync(investmentHome, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

async function run(
  tool: Tool,
  input: Record<string, unknown>,
): Promise<{ result: SkillResult; output?: { output?: string; outputSchemaIssues?: ReturnType<typeof validateAgainstOutputSchema> } }> {
  const registry = new Map<string, Tool>();
  registry.set(tool.id, tool);
  const executor = new ToolExecutor(registry);
  const exec = await executor.execute(tool, input);
  const output = exec.output as { output?: string; outputSchemaIssues?: ReturnType<typeof validateAgainstOutputSchema> } | undefined;

  let result: SkillResult = {};
  if (typeof output?.output === 'string') {
    try {
      result = JSON.parse(output.output) as SkillResult;
    } catch {
      throw new Error(
        `Skill ${tool.id} did not emit parseable JSON. Raw output:\n${String(output?.output).slice(0, 500)}`,
      );
    }
  }
  return { result, output };
}

function bodyOf(result: SkillResult): string {
  return ((result.present || []) as PresentBlock[]).map((b) => b.body).join('\n');
}

function assertPresentClean(result: SkillResult) {
  assertPresentCleanShared(result, { rejectTemplateBraces: true });
}

describe('Investment market data stages by default and never silently calls the API', () => {
  it('dry-run with no endpoint reports not-connected', async () => {
    {
      const { result, output } = await run(INVESTMENT_MARKET_DATA, {
        symbols: ['AAPL', 'MSFT'],
        dryRun: true,
      });
      expect(result.success).toBe(false);
      expect(result.status).toBe('not-connected');
      expect(result.error).toMatch(/not connected/i);
      const data = result.data as Record<string, unknown>;
      expect(data.sent).toBe(false);
      expect(data.endpoint).toBeNull();
      const body = bodyOf(result);
      expect(body).toMatch(/Not connected/i);
      expect(body).toContain('AAPL');
      expect(body).toContain('MSFT');
      expect(body).toMatch(/no request sent/i);
      assertPresentClean(result);
      expect(output?.outputSchemaIssues || []).toEqual([]);
    }
  });

  it('dry-run with endpoint configured shows the staged request without sending', async () => {
    {
      // The endpoint is Skill configuration, not a deployment env var.
      const configured = {
        ...INVESTMENT_MARKET_DATA,
        externalConfig: { endpoint: 'https://api.example.invalid/v1/marketdata' },
      } as unknown as Tool;
      const { result } = await run(configured, {
        symbols: ['TSLA'],
        interval: '1d',
        startDate: '2024-01-01',
        endDate: '2024-06-30',
        dryRun: true,
      });
      expect(result.success).toBe(true);
      expect(result.status).toBe('dry-run');
      const data = result.data as Record<string, unknown>;
      expect(data.sent).toBe(false);
      expect(data.endpoint).toBe('https://api.example.invalid/v1/marketdata');
      const body = bodyOf(result);
      expect(body).toMatch(/dry run/i);
      expect(body).toContain('TSLA');
      expect(body).toContain('2024-01-01');
      expect(body).not.toMatch(/HTTP status|Response received/i);
      assertPresentClean(result);
    }
  });

  it('refuses a live call without explicit confirmation', async () => {
    await expect(
      run(INVESTMENT_MARKET_DATA, { symbols: ['AAPL'], dryRun: false }),
    ).rejects.toThrow(/confirmation/i);
  });

  it('reports not-connected even when confirmation is given (no endpoint)', async () => {
    const { result } = await run(INVESTMENT_MARKET_DATA, {
      symbols: ['AAPL'],
      dryRun: false,
      confirmation: true,
    });
    expect(result.success).toBe(false);
    expect(result.status).toBe('not-connected');
    assertPresentClean(result);
  });

  it('selects the quote operation when only symbols are supplied', async () => {
    // No routing enum and no free-text `request`: the operation is whatever the
    // declared inputs select, and symbols with no range select the default quote.
    const { result } = await run(INVESTMENT_MARKET_DATA, {
      dryRun: true,
      symbols: ['AAPL'],
    });
    expect(result.status).toBe('not-connected');
    expect(result.error).toMatch(/endpoint/i);
    assertPresentClean(result);
  });

  it('output satisfies its declared outputSchema on every path', async () => {
    const inputs: Record<string, unknown>[] = [
      { dryRun: true },
      { symbols: ['AAPL'], dryRun: true },
      { symbols: ['AAPL'], dryRun: false, confirmation: true },
    ];
    for (const input of inputs) {
      const { result, output } = await run(INVESTMENT_MARKET_DATA, input);
      expect(validateAgainstOutputSchema(result, INVESTMENT_MARKET_DATA.outputSchema)).toEqual([]);
      expect(output?.outputSchemaIssues || []).toEqual([]);
    }
  });
});
