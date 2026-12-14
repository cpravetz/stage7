import { logger, httpRequest } from '@stage7/shared';

export async function reportBrainComplaint(requestId: unknown, reason: string, missionId?: string): Promise<void> {
    if (typeof requestId !== 'string' || !requestId.trim()) {
      logger.warn(
        { missionId, reason },
        'Cannot report rejected plugin-generation output to Brain without a request ID',
      );
      return;
    }

    const brainUrl = (process.env.BRAIN_URL || 'http://brain:3100').replace(/\/+$/, '');
    try {
      const response = await httpRequest(`${brainUrl}/api/brain/complaint`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: requestId.trim(), reason: reason.slice(0, 2_000), missionId }),
        timeoutMs: 5_000,
      });
      if (!response.ok) {
        const details = await response.text();
        logger.error(
          { missionId, requestId, status: response.status, details: details.slice(0, 300) },
          'Brain rejected a plugin-generation quality complaint',
        );
        return;
      }
      logger.info(
        { missionId, requestId, reason },
        'Plugin-generation validation complaint recorded',
      );
    } catch (error) {
      logger.error(
        { missionId, requestId, error: error instanceof Error ? error.message : String(error) },
        'Failed to report a plugin-generation quality complaint',
      );
    }
  }

