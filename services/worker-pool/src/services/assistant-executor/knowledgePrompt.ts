import { AssistantDefinition, logger } from '@stage7/shared';
import type { KnowledgeService } from '../KnowledgeService';
import {
  applyKnowledgeBudget,
  fuseKnowledgeRankings,
  knowledgeQueryTokens,
  rankKnowledgeEntries,
  selectLessons,
} from '../knowledgeBudget';

export interface KnowledgePromptBlocks {
  knowledgeBlock: string;
  lessonsBlock: string;
}

async function computeSemanticScores(
  knowledge: KnowledgeService,
  definition: AssistantDefinition,
  prompt: string,
  knowledgeTenant: string,
  knowledgeRecords: Awaited<ReturnType<KnowledgeService['listForAssistantWithMeta']>>,
): Promise<Map<string, number> | undefined> {
  // Semantic retrieval: the task prompt is embedded once per execution and
  // fused with the lexical ordering by RRF. A null embedding (no model
  // configured, or the call failed) skips fusion entirely, which keeps the
  // ranking — and therefore the rendered prompt — byte-identical to the
  // lexical-only path.
  const queryEmbedding = await knowledge.embedQuery(prompt);
  if (!queryEmbedding) return undefined;
  const vectorScores = await knowledge.semanticScores(
    queryEmbedding.vectors[0],
    queryEmbedding.model,
    50,
    knowledgeTenant,
  );
  const lexicalOrder = rankKnowledgeEntries(
    knowledgeRecords,
    knowledgeQueryTokens(definition.id, definition.name, prompt),
  ).map((r) => r.entry.id);
  return fuseKnowledgeRankings(lexicalOrder, vectorScores);
}

export async function loadKnowledgeBlocks(
  knowledge: KnowledgeService,
  definition: AssistantDefinition,
  prompt: string,
): Promise<KnowledgePromptBlocks> {
  // Knowledge is read from the store on every execution, not carried on the
  // definition, so that entries recorded for this assistant — or shared with
  // all of them — take effect without redeploying. Entries are ranked (tag
  // match against the assistant/task first, recency second) and capped to a
  // character budget so a growing store cannot overflow the context window.
  // The read is tenant-scoped: an assistant only ever sees knowledge in its
  // own tenant (multi-tenancy), never another tenant's shared or owned entries.
  const knowledgeTenant = definition.tenantId || 'system';
  const knowledgeRecords = await knowledge.listForAssistantWithMeta(definition.id, knowledgeTenant);
  if (knowledgeRecords.length === 0) {
    logger.warn(
      { assistantId: definition.id },
      'Assistant has no knowledge in the store; executing without knowledge block',
    );
  }

  const semanticScores = await computeSemanticScores(
    knowledge,
    definition,
    prompt,
    knowledgeTenant,
    knowledgeRecords,
  );

  const rankedKnowledge = rankKnowledgeEntries(
    knowledgeRecords,
    knowledgeQueryTokens(definition.id, definition.name, prompt),
    semanticScores,
  );
  const budgeted = applyKnowledgeBudget(rankedKnowledge);
  const lessons = selectLessons(budgeted.selected);
  const lessonIds = new Set(lessons.map((l) => l.id));
  const knowledgeEntries = budgeted.selected
    .filter((r) => !lessonIds.has(r.entry.id))
    .map((r) => r.entry);

  // Knowledge content is authored as multi-line markdown in per-assistant
  // files, so each entry is rendered as its own labelled section rather than
  // flattened onto one line. High-confidence lessons render in their own
  // section; excluding them here keeps the budget spent exactly once.
  return {
    knowledgeBlock: knowledgeEntries.length > 0
      ? `\n\n## Your Knowledge\n${knowledgeEntries.map((k) => `### ${k.title}\n${k.content}`).join('\n\n')}`
      : '',
    lessonsBlock: lessons.length > 0
      ? `\n\n## Lessons from past missions\n${lessons.map((k) => `### ${k.title}\n${k.content}`).join('\n\n')}`
      : '',
  };
}
