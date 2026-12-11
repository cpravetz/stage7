import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  assistantDiscoveryFindings,
  ADK_OPTOUT_FILENAME,
  TEMPLATE_ASSISTANT_DIRNAME,
} from '../src/adk/validate';

/**
 * Assistant folder/list parity (OD-35 D2): the drift rule fails when a folder
 * under src/assistants/ is missing from ASSISTANT_IDS (except the scaffolding
 * template, excluded in code, or a folder carrying an explicit opt-out marker)
 * and when a listed id has no folder behind it.
 */
describe('assistant discovery drift rule (OD-35 D2)', () => {
  let root: string;
  const listedIds = ['analytics', 'career'];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-discovery-'));
    for (const id of listedIds) fs.mkdirSync(path.join(root, id));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('flags an extra folder that is not listed', () => {
    fs.mkdirSync(path.join(root, 'rogue'));
    const findings = assistantDiscoveryFindings(root, listedIds);
    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe('assistant-list-drift');
    expect(findings[0].severity).toBe('error');
    expect(findings[0].assistantId).toBe('rogue');
  });

  it('flags a listed id with no folder behind it', () => {
    fs.rmSync(path.join(root, 'career'), { recursive: true });
    const findings = assistantDiscoveryFindings(root, listedIds);
    expect(findings).toHaveLength(1);
    expect(findings[0].severity).toBe('error');
    expect(findings[0].assistantId).toBe('career');
  });

  it('does not flag the scaffolding template folder', () => {
    fs.mkdirSync(path.join(root, TEMPLATE_ASSISTANT_DIRNAME));
    const findings = assistantDiscoveryFindings(root, listedIds);
    expect(findings).toHaveLength(0);
  });

  it('does not flag a folder carrying the opt-out marker', () => {
    fs.mkdirSync(path.join(root, 'wip-assistant'));
    fs.writeFileSync(path.join(root, 'wip-assistant', ADK_OPTOUT_FILENAME), '');
    const findings = assistantDiscoveryFindings(root, listedIds);
    expect(findings).toHaveLength(0);
  });
});
