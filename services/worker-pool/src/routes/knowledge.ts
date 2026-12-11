import { Router } from "express";
import {
  asyncHandler,
  DEFAULT_TENANT_ID,
  requestTenantId,
  requireTenantContext,
  Stage7Error,
  logger,
} from "@stage7/shared";
import { knowledgeService } from "../utils/sharedInstance";

const router: Router = Router();
router.use(requireTenantContext());

/** Retrieval defaults; a caller may ask for fewer, never for an unbounded page. */
const DEFAULT_TOP_K = 5;
const MAX_TOP_K = 25;

/**
 * Retrieval over the unified knowledge store for `ctx.knowledge.query`.
 *
 * `KnowledgeService.search` already ranks entries for an assistant: its own
 * assistant-scoped entries plus everything shared with every assistant, which is
 * the same union the Overview promises RAG retrieval covers (static domain
 * knowledge seeded at deployment + dynamic learnings). The executor's sandbox
 * runtime cannot import that service, so this route is the one call it needs.
 *
 * The result shape is deliberately narrow — `{ text, source }` — because that is
 * the whole `ctx.knowledge.query` contract. Returning stored entries would hand
 * handlers fields (scope, tenant, origin, vectors) they have no business reading,
 * and would turn an internal storage change into an ADK-visible one.
 */
router.get(
  "/knowledge/search",
  asyncHandler(async (req, res) => {
    const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
    if (!query) {
      throw Stage7Error.badRequest("q is required");
    }
    const assistantId =
      typeof req.query.assistantId === "string" && req.query.assistantId.trim()
        ? req.query.assistantId.trim()
        : undefined;
    // The tool-executor run that issued this query (OD-35 D8); logged, never
    // scoped on — retrieval stays tenant-scoped, the id only joins traces.
    const executionId =
      typeof req.query.executionId === "string" && req.query.executionId.trim()
        ? req.query.executionId.trim()
        : undefined;

    const requested = Number.parseInt(String(req.query.topK ?? ""), 10);
    const topK =
      Number.isFinite(requested) && requested > 0
        ? Math.min(requested, MAX_TOP_K)
        : DEFAULT_TOP_K;
    // Retrieval is tenant-scoped: a caller with no verified tenant (a service
    // caller) searches the deployment scope the seeded knowledge lives in.
    const tenantId = requestTenantId(req) ?? DEFAULT_TENANT_ID;

    try {
      const entries = assistantId
        ? await knowledgeService.search(query, assistantId, topK, tenantId)
        : await knowledgeService.search(query, undefined, topK, tenantId);
      res.json({
        results: entries.map((entry) => ({
          text: entry.content,
          // The entry's own identity is the provenance a handler would cite.
          source: entry.source || entry.title || entry.id,
        })),
      });
    } catch (err) {
      // Retrieval is an enrichment, not a precondition: an unavailable store must
      // not fail the Skill. Report an empty result and leave the decision to the
      // handler, which sees `ctx.knowledge` resolve with nothing rather than throw.
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), assistantId, executionId },
        "Knowledge search unavailable; returning no results",
      );
      res.json({ results: [], degraded: true });
    }
  }),
);

export default router;
