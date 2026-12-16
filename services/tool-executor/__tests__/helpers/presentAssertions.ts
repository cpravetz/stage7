/**
 * Shared assertions for skill "present" blocks used across the assistant skill
 * test suites. Keeps the duplication in one place so every suite enforces the
 * same cleanliness contract on generated presentation blocks.
 */

export interface PresentBlock {
  id: string;
  title?: string;
  body: string;
  kind?: string;
}

export interface PresentSkillResult {
  present?: PresentBlock[];
}

export interface PresentAssertionOptions {
  /** Also reject unresolved `{{...}}` template placeholders. */
  rejectTemplateBraces?: boolean;
}

export function assertPresentClean(
  result: PresentSkillResult,
  options: PresentAssertionOptions = {},
): void {
  const blocks = result.present;
  expect(Array.isArray(blocks)).toBe(true);
  expect((blocks as PresentBlock[]).length).toBeGreaterThan(0);
  for (const block of blocks as PresentBlock[]) {
    expect(typeof block.body).toBe("string");
    expect(block.body.trim().length).toBeGreaterThan(0);
    expect(block.body).not.toMatch(/undefined|NaN|\[object Object\]/);
    expect(block.body).not.toContain('{"');
    expect(block.body).not.toMatch(/"\w+":/);
    if (options.rejectTemplateBraces) {
      expect(block.body).not.toMatch(/\{\{|\}\}/);
    }
    expect(block.body.toLowerCase()).not.toMatch(
      /lorem ipsum|\bTODO\b|\bTBD\b|placeholder/,
    );
    if (block.title) {
      expect(
        block.body
          .trim()
          .toLowerCase()
          .startsWith(block.title.trim().toLowerCase()),
      ).toBe(false);
    }
  }
}
