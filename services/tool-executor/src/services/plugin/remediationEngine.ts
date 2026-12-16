import {
  buildPluginTruncatedCompletionQuery,
  buildPluginContentRepairQuery,
  buildPluginSchemaRepairQuery,
  buildPluginRegistryRepairQuery,
  buildPluginTestFailureRepairQuery,
  buildContractRepairQuery,
} from './remediationQueries';
import { looksTruncated } from './jsonUtils';

export interface RemediationQueryInput {
  kind: 'truncated' | 'missing' | 'schema' | 'registry' | 'testFailure' | 'contract';
  reason?: string;
  description?: string;
  testContract?: unknown;
  previousContent?: string;
  id?: string;
  sourceCode?: string;
  failedCases?: string[];
  requirements?: string[];
}

export interface RemediationDecision {
  focusedQuery: string | null;
}

/**
 * Maps a concrete defect to the minimal incremental remediation query for it.
 * Each defect class builds its own focused query (truncated prefix to
 * complete, content envelope fix, schema repair, registry id repair, test
 * failure repair, or contract repair).
 */
export function resolveRemediationQuery(input: RemediationQueryInput): RemediationDecision {
  switch (input.kind) {
    case 'truncated': {
      const previousContent = input.previousContent ?? '';
      return {
        focusedQuery: looksTruncated(previousContent)
          ? buildPluginTruncatedCompletionQuery(previousContent)
          : buildPluginContentRepairQuery({
            description: input.description ?? '',
            testContract: input.testContract,
            reason: input.reason ?? 'response was cut off before the JSON object completed',
            previousContent,
          }),
      };
    }
    case 'missing': {
      return {
        focusedQuery: buildPluginContentRepairQuery({
          description: input.description ?? '',
          testContract: input.testContract,
          reason: input.reason ?? 'response was not a JSON object',
          previousContent: input.previousContent,
        }),
      };
    }
    case 'schema': {
      return {
        focusedQuery: buildPluginSchemaRepairQuery({
          reason: input.reason ?? 'generated plugin failed schema validation',
          description: input.description,
          testContract: input.testContract,
          previousContent: input.previousContent,
        }),
      };
    }
    case 'registry': {
      return {
        focusedQuery: buildPluginRegistryRepairQuery(input.id ?? ''),
      };
    }
    case 'testFailure': {
      return {
        focusedQuery: buildPluginTestFailureRepairQuery({
          description: input.description ?? '',
          testContract: input.testContract,
          sourceCode: input.sourceCode ?? '',
          failedCases: input.failedCases ?? [],
        }),
      };
    }
    case 'contract': {
      return {
        focusedQuery: buildContractRepairQuery({
          description: input.description ?? '',
          requirements: input.requirements ?? [],
          reason: input.reason ?? 'acceptance contract is invalid',
          previousContent: input.previousContent,
        }),
      };
    }
  }
}
