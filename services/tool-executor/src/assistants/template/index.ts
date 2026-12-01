import { Tool } from '../../types';
import { TEMPLATE_EXAMPLE_SKILL } from './skills/example-skill';
import { TEMPLATE_EXAMPLE_TOOL } from './tools/example-tool';
import { createWorkflow } from '../../adk/workflow-common';

export const templateCanonicalSkills: Tool[] = [
  TEMPLATE_EXAMPLE_SKILL,
];

export const templateLowerOrderTools: Tool[] = [
  TEMPLATE_EXAMPLE_TOOL,
];

export const templateSkills = [...templateCanonicalSkills, ...templateLowerOrderTools];

export const templateWorkflow = createWorkflow({
  assistant: 'Template',
  productObject: 'replace / with your product object',
  flow: 'intake → action',
  skills: templateSkills,
});
