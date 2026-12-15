import { createDeclarativeCodeSkill, SchemaProps } from '../../../adk/code-skill-factory';
import { SCRIPT_FORMATTING_PREAMBLE } from './script-formatting/preamble';

// Preamble-injected helpers (sandbox IIFE scope).
declare function parseScreenplayElements(script: string, style: string): any[];
declare function renderStandardLayout(elements: any[]): string[];
declare function renderFountainLayout(elements: any[]): string[];
declare function countScreenplayWords(elements: any[]): number;
declare function estimateScreenplayPages(wordCount: number): number;
declare function assembleFormattedBody(outputLines: string[], targetFormat: string): string;
declare function countScreenplayElements(elements: any[]): Record<string, number>;
declare function buildFormatChecks(elements: any[], counts: Record<string, number>): any[];
declare function dispatchScriptSubmission(args: any): Promise<{ status: string; message: string; response: any }>;
declare function buildFormattingReport(args: any): string[];

const SCRIPT_FORMATTING_INPUT = {
  type: 'object',
  properties: {
    script: SchemaProps.textarea({ title: 'Script', description: 'Raw script text to format', order: 1, hint: 'Paste the script; scene headings, character cues, parentheticals and dialogue are detected automatically' }),
    title: SchemaProps.text({ title: 'Title', description: 'Script title used on the submission artifact', order: 2, default: 'Untitled script', hint: 'Display title on the formatted and submitted script' }),
    format: SchemaProps.select(['standard', 'fountain', 'finaldraft', 'celtx', 'writerduet'], { title: 'Input Format', description: 'Input script format', order: 3, default: 'standard', hint: 'How the pasted script is currently written' }),
    targetFormat: SchemaProps.select(['pdf', 'fountain', 'finaldraft', 'celtx', 'txt'], { title: 'Target Format', description: 'Output format', order: 4, default: 'fountain', hint: 'fountain emits Fountain syntax; the others emit industry standard screenplay layout' }),
    sceneHeadingStyle: SchemaProps.select(['smart', 'master'], { title: 'Scene Heading Style', description: 'Whether to normalize or uppercase scene headings', order: 5, default: 'smart', hint: 'smart fixes INT./EXT. and a missing time of day; master uppercases everything' }),
    pageSize: SchemaProps.select(['US Letter', 'A4'], { title: 'Page Size', description: 'Page size for the formatted script', order: 6, default: 'US Letter', hint: 'Recorded on the artifact' }),
    submitTo: SchemaProps.stringArray({ title: 'Submit To', description: 'Platforms the script is destined for', order: 7, hint: 'e.g. blacklist, coverage-services, contests' }),
    scriptId: SchemaProps.text({ title: 'Script ID', description: 'Identifier of the script this submission belongs to', order: 8, default: 'default', hint: 'Recorded on the submission so it is attributable to the same characters/<scriptId> cast store the other scriptwriting skills read' }),
    submissionEndpointUrl: SchemaProps.url({ title: 'Submission Endpoint', description: 'Endpoint that receives the formatted submission', order: 9, hint: 'Required before any platform submission can actually be sent' }),
    dryRun: SchemaProps.boolean({ title: 'Dry Run', description: 'Stage the submission without sending it', order: 10, default: true, hint: 'When true, no request leaves the system even if an endpoint is configured' }),
    confirmation: SchemaProps.boolean({ title: 'Confirmation', description: 'Explicit approval to submit', order: 11, default: false, hint: 'Required in addition to dryRun false before anything is sent' }),
  },
  required: ['script'],
};

const SCRIPT_FORMATTING_OUTPUT = {
  type: 'object',
  properties: {
    success: { type: 'boolean', description: 'Whether formatting completed' },
    data: { type: 'object', description: 'Formatted script, element counts, format checks, honest submission status, and a formatted report' },
      present: {
      type: 'array',
      description: 'Pre-formatted, user-facing text blocks. This is how a skill controls its own layout without the renderer needing any knowledge of the skill.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Stable identifier for the block' },
          title: { type: 'string', description: 'Optional heading shown above the block' },
          kind: { type: 'string', description: "How to interpret the body. Defaults to 'text'." },
          body: { type: 'string', description: 'Pre-formatted plain text, rendered verbatim with line breaks preserved' },
        },
        required: ['id', 'body'],
      },
    },
    error: { type: 'string', description: 'Validation or execution error message' },
  },
  required: ['success', 'present'],
};

export const SCRIPT_FORMATTING_SUBMISSION_MANAGER = createDeclarativeCodeSkill({
  id: 'scriptwriting-script-formatting-submission-manager',
  name: 'Script Formatting & Submission Manager',
  description: 'Parses raw script text into scene headings, action, character cues, parentheticals, dialogue and transitions, then re-renders it in Fountain syntax or industry-standard screenplay layout with page markers. Submission status reports exactly what was sent: nothing is claimed as submitted without a configured endpoint and explicit confirmation.',
  persistenceEnvVar: 'ASSISTANT_HOME',
  inputSchema: SCRIPT_FORMATTING_INPUT,
  outputSchema: SCRIPT_FORMATTING_OUTPUT,
  triggers: [
    // User, not Event: `script` is a required input and the handler now returns an
    // honest "No script was supplied" when it is absent, so with no wired edge to
    // deliver a script there is nothing but a person who can invoke it.
    { kind: 'user', phrase_examples: ['Format this script for submission', 'Lay this out as a Fountain screenplay', 'Prepare this draft for a platform'] },
  ],
  confirmBeforeSend: true,
  emitEvent: 'scriptwriting.script_submission.sent',
  domainKnowledge: 'Screenplay formatting standards (Master Scene Heading style), script submission platforms, industry formatting guidelines',
  isSkill: true,
  preamble: SCRIPT_FORMATTING_PREAMBLE,
  manifest: {
    configSchema: {
      type: 'object',
      properties: {
        apiKey: {
          type: 'string',
          description: 'Upstream service API key (set in this Skill configuration, or a vault secret)',
          configKey: 'apiKey',
          label: 'upstream service API key',
        },
      },
      required: [],
    },
    endpointConfigKey: 'submissionEndpointUrl'
  },
  handler: async function handler(input, ctx) {

      const script = String(input.script || '');
      const format = String(input.format || 'standard');
      const targetFormat = String(input.targetFormat || 'fountain');
      const submitTo = Array.isArray(input.submitTo) ? input.submitTo.map(String) : [];
      const pageSize = String(input.pageSize || 'US Letter');
      const sceneHeadingStyle = String(input.sceneHeadingStyle || 'smart');

      if (!script.trim()) {
        // This guard used to have an empty body, so a blank script fell straight
        // through a handler that also had no return statement. The skill then
        // finished with "Execution completed with no output" instead of saying
        // why it produced nothing (0.8, 1.1).
        return {
          success: false,
          error: 'No script was supplied to format.',
          data: null,
          present: [
            {
              id: 'missing-script',
              title: 'Nothing to format',
              kind: 'text',
              body: 'Paste the script text you want formatted into the Script field, then run the Skill again.',
            },
          ],
        };
      }

      // ---- Element parsing ---------------------------------------------------------
      const elements = parseScreenplayElements(script, sceneHeadingStyle);

      // ---- Rendering ---------------------------------------------------------------
      const standardLines = renderStandardLayout(elements);
      const wordCount = countScreenplayWords(elements);
      const estimatedPages = estimateScreenplayPages(wordCount);

      const outputLines = targetFormat === 'fountain' ? renderFountainLayout(elements) : standardLines;
      const body = targetFormat === 'fountain'
        ? outputLines.join('\n')
        : assembleFormattedBody(outputLines, targetFormat);

      // ---- Format verification -----------------------------------------------------
      const counts = countScreenplayElements(elements);
      const formatChecks = buildFormatChecks(elements, counts);

      // ---- Submission --------------------------------------------------------------
      const endpoint = String(input.submissionEndpointUrl || String(ctx.config?.submissionEndpointUrl || ''));
      const apiKey = String((ctx.getCredential ? ctx.getCredential('apiKey') : undefined) || '');
      const dryRun = input.dryRun !== false;
      const confirmed = input.confirmation === true || input.confirmed === true;

      const artifact = {
        title: String(input.title || 'Untitled script'),
        targetFormat: targetFormat,
        pageSize: pageSize,
        submitTo: submitTo,
        wordCount: wordCount,
        estimatedPages: estimatedPages,
        content: body,
      };

      const submission = await dispatchScriptSubmission({
        submitTo, endpoint, apiKey, dryRun, confirmed, artifact,
      });
      const submissionStatus = submission.status;
      const submissionMessage = submission.message;
      const submissionResponse = submission.response;

      const reportLines = buildFormattingReport({
        format, targetFormat, pageSize, title: artifact.title, counts, wordCount, estimatedPages,
        formatChecks, submitTo, endpoint, submissionStatus, submissionMessage, submissionResponse, body,
      });

      const output: any = {
        id: 'sfm_' + Date.now(),
        title: artifact.title,
        scriptId: String(input.scriptId || 'default').trim() || 'default',
        format: format,
        targetFormat: targetFormat,
        pageSize: pageSize,
        submitTo: submitTo,
        wordCount: wordCount,
        estimatedPages: estimatedPages,
        elementCounts: counts,
        formatChecks: formatChecks,
        submissionStatus: submissionStatus,
        submissionMessage: submissionMessage,
        submissionEndpoint: endpoint || null,
        submissionResponse: submissionResponse,
        generatedAt: new Date().toISOString(),
      };

      const store = ctx.store.load('formatting-submissions', []);
      store.push(output);
      ctx.store.save('formatting-submissions', store);
      output.storePath = ctx.store.getFilePath('formatting-submissions');

      // The skill owns its report and screenplay layout. 'present' is the generic block contract.
      const present = [
        {
          id: 'formatting-report',
          title: output.title,
          kind: 'text',
          body: reportLines.join('\n'),
        },
      ];
      return {
        success: true,
        data: { ...output, present },
        present,
      };
    }
  });
