import { logger } from '@stage7/shared';
import type { HarnessComposeRequest, HarnessComposeResult } from './types';
import type { HarnessEditSpec, HarnessProbeEvidence } from './types';
import { proposeHarnessEdit } from './proposal';

export class HarnessLoop {
  constructor(private readonly probes: any) {}

  async compose(request: HarnessComposeRequest): Promise<HarnessComposeResult> {
    const specs: HarnessEditSpec[] = [];
    const evidence: HarnessProbeEvidence[] = [];
    const rejected: Array<{ candidateId: string; reason: string }> = [];
    const accepted: string[] = [];
    const pendingApproval: string[] = [];

    let harness = request.current;

    for (const candidate of request.candidates ?? []) {
      if (!candidate.probe) {
        rejected.push({
          candidateId: candidate.id,
          reason: candidate.probeId
            ? `the probe "${candidate.probeId}" was not resolved before the loop ran`
            : 'the candidate names no probe',
        });
        continue;
      }

      const proposal = proposeHarnessEdit(harness, candidate, request.policy);

      if ('rejection' in proposal) {
        rejected.push({ candidateId: candidate.id, reason: proposal.rejection.reason });
        logger.warn(
          { candidateId: candidate.id, findings: proposal.rejection.findings },
          'Harness candidate refused before probing',
        );
        continue;
      }

      const spec = proposal.spec;
      specs.push(spec);

      const probeResult = await this.probes.run({
        ...candidate.probe,
        probeId: candidate.probe.probeId ?? `${candidate.id}:probe`,
        productionRoots: candidate.probe.productionRoots ?? request.productionRoots ?? [],
        files: {
          ...(candidate.probe.files ?? {}),
          ...(request.fixtures ?? {}),
          'harness.json': JSON.stringify(spec.merged, null, 2),
          'harness.prompt': spec.merged.systemPrompt ?? '',
        },
      });

      const record: HarnessProbeEvidence = {
        candidateId: candidate.id,
        probeId: probeResult.probeId,
        kind: candidate.kind,
        rationale: candidate.rationale,
        ok: probeResult.ok,
        exitCode: probeResult.exitCode,
        durationMs: probeResult.durationMs,
        timedOut: probeResult.timedOut,
        networkIsolation: probeResult.networkIsolation,
        diffHash: spec.diffHash,
        changedPaths: spec.changedPaths,
        gate: spec.gate,
        error: probeResult.error,
        validationError: probeResult.validationError,
        warnings: probeResult.warnings,
        decidedAt: new Date().toISOString(),
      };
      evidence.push(record);

      if (!probeResult.ok) {
        rejected.push({
          candidateId: candidate.id,
          reason: probeResult.validationError ?? probeResult.error ?? 'the probe did not pass',
        });
        continue;
      }

      if (spec.gate.requiresConfirmation && !request.confirmation) {
        pendingApproval.push(candidate.id);
        continue;
      }

      harness = spec.merged;
      accepted.push(candidate.id);
    }

    const applied = accepted.length > 0;
    const approvalRequired = pendingApproval.length > 0;

    const result: HarnessComposeResult = {
      harness,
      applied,
      accepted,
      pendingApproval,
      rejected,
      evidence,
      specs,
      approvalRequired,
      reason: applied
        ? approvalRequired
          ? `composed ${accepted.length} edit(s); ${pendingApproval.length} edit(s) are held for approval`
          : `composed ${accepted.length} edit(s)`
        : approvalRequired
        ? 'every candidate that passed is held for approval'
        : 'no candidate passed its probe',
    };

    logger.info(
      {
        accepted: accepted.length,
        pendingApproval: pendingApproval.length,
        rejected: rejected.length,
        approvalRequired,
      },
      'Harness loop composed',
    );

    return result;
  }
}
