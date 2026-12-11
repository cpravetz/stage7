# Composing a Persistent Assistant in stage7: The Career Coach as a Case Study

> **ARCHIVED — not canonical.** This career-coach case study is preserved as history and no
> longer maintained; it is not part of the five canonical ADK guides (see
> [../README.md](../README.md)). Its API references describe an older composition layer and
> its link targets may not resolve. Read [ADK_DEVELOPER_GUIDE.md](../ADK_DEVELOPER_GUIDE.md)
> and [TOOL_DEVELOPMENT_AND_HOST_API.md](../TOOL_DEVELOPMENT_AND_HOST_API.md) for current
> authoring guidance.

## What the ADK actually builds

stage7's core is an agentic platform: given a mission, a planning agent builds a workplan that can include sub-plans, loops and branches, not just a flat task list. When an agent in that workplan needs a capability it doesn't have, it creates a new tool to fill the gap rather than failing. None of that requires writing code.

The Assistant Development Kit (ADK) sits on top of this and is for developers who want more than a one-off mission: a persistent, domain-savvy agent with its own skills, a UX beyond chat, a knowledgebase, and policies that outlive a single mission. The bundled Career Coach assistant (documented in `JOBSEARCH_QUICKSTART.md` and `docs/CAREER_COACH_USER_GUIDE.md`) is the clearest shipped example of this composition, covering job search, apply and prep skills bound to a single product object. This article uses it to walk through `createTool`, `createWorkflow` and `createAssistant` as documented in `docs/ADK/README.md`, and the two runtime behaviors that come with that composition: product-object continuity and the `confirmBeforeSend` approval gate.

The Career Coach assistant lives at `services/tool-executor/src/assistants/career/`, alongside the other bundled assistants (analytics, content, event, healthcare, sales, support, and others) under `services/tool-executor/src/assistants/`. The code below illustrates the documented composition pattern; the Career Coach's own workflow definitions follow the same `createTool`/`createWorkflow`/`createAssistant` shape.

```javascript
// Illustrative — mirrors the createTool/createWorkflow/createAssistant
// pattern documented in docs/ADK/README.md, as used by the Career Coach
// under services/tool-executor/src/assistants/career/.

const searchJobsTool = createTool({
  name: 'searchJobs',
  isSkill: false,
  inputSchema: { query: 'string', location: 'string' },
  outputSchema: { listings: 'array' },
});

const applyToJobSkill = createTool({
  name: 'applyToJob',
  isSkill: true,
  inputSchema: { jobId: 'string', resumeId: 'string' },
  outputSchema: { applicationId: 'string', status: 'string' },
  // Per the v9 spec, confirmBeforeSend is applied by the runtime to
  // skills that act on the user's behalf against external systems;
  // it is not a flag the tool author sets or can turn off.
});

const jobSearchWorkflow = createWorkflow({
  name: 'jobSearchWorkflow',
  product: 'candidate',
  skills: [searchJobsTool, applyToJobSkill],
  flow: 'search listings, shortlist, prepare application materials, apply',
});

const careerCoach = createAssistant({
  id: 'career-coach',
  product: 'candidate',
  workflows: [jobSearchWorkflow],
  contextPolicy: { singleProductObject: true },
});
```

## Product-object continuity

stage7's context policy keeps one product object active across a session and rejects a cross-object handoff unless it's explicitly flagged. For the Career Coach, the product object is the candidate's job search — the active application, resume version and target role. If a user tries to pivot mid-session to a different kind of request outside that object, the context policy is what stops the assistant from silently carrying state across into something it doesn't apply to. This is enforced by the runtime, not by prompt instructions, which is the distinction the ADK docs draw between a typed composition and a prompt-plus-tool-list agent.

## confirmBeforeSend in action

The `applyToJob` skill submits an application to an external system on the user's behalf. Per `docs/assistants_design_0922_v9.md`, any skill with that shape — acting externally, not just reading data — carries a runtime-enforced `confirmBeforeSend` gate that the skill author cannot disable. Lower-order tools like `searchJobs`, which only read listings, carry no such gate. This is what should make "the assistant submitted twelve applications without asking" not a failure mode that needs a bug report — it needs the gate to be reviewed as working as documented, which is itself something worth independently checking rather than taking as given.

## Validated against the composition test suite

`services/tool-executor/__tests__/adk-appendix-a.test.ts`, `adk-governance.test.ts`, and `adk-validate-cadence.test.ts` validate the `createAssistant`/`createTool`/`createWorkflow` composition and governance. They validate the composition pattern the bundled assistants are built from, not the Career Coach specifically. Whether the Career Coach's own workflow definitions have assistant-specific tests is not established here.

## Limitations and open questions

Several things are unresolved and worth stating plainly rather than glossing over:

- The bundled assistants, including Career Coach, are usable as-is for their documented domains; they become scaffolds when external system integration is required.
- Assistant blueprints live under `services/tool-executor/src/assistants/<id>/` (per `docs/ADK/README.md`), which is where the Career Coach's files actually are.
- Multi-tenant isolation is enforced at the service boundary: the gateway verifies identity and the artifact/knowledge/assistant/skill/vault stores scope data by `tenantId`/`orgId`. Per-tenant cryptographic data keys are not implemented.
- No benchmark or usage data exists for how the Career Coach performs on real job applications; none is claimed here.

The composition model — tools, skills, workflows and assistants as typed, policy-bound objects rather than a prompt and a tool list — is the part of stage7 that's documented and test-covered. How far that model has actually been built out for any one bundled assistant, including the Career Coach, is something to check against the current source before relying on it.