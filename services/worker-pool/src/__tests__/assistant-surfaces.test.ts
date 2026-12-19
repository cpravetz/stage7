import {
  AssistantSurfaceConfigError,
  parseAssistantSurface,
  parseAssistantSurfaces,
} from '../data/assistantSurfaces';

/**
 * OD-46 Part 1: the surfaces block is data — parsed, validated, and attached
 * to the assistant definition at manifest load. Absent = no surface, no tab,
 * no crash; malformed = fail startup naming the assistant and surface.
 */

const validSurface = {
  type: 'external-embed',
  title: 'Review',
  baseUrlEnv: 'HAUX_REVIEW_BASE_URL',
  embed: { params: { embed: '1' } },
  deepLink: { param: 'engagement', value: 'eng-auto-ingress-{connectionId}' },
  popout: true,
  probe: { path: '/api/gateway/surfaces/review/health' },
  connection: 'haux',
};

describe('parseAssistantSurfaces', () => {
  it('returns undefined when the block is absent — no surface, no crash', () => {
    expect(parseAssistantSurfaces('career', undefined)).toBeUndefined();
  });

  it('returns undefined for an empty block', () => {
    expect(parseAssistantSurfaces('career', {})).toBeUndefined();
  });

  it('parses a valid surfaces block', () => {
    const surfaces = parseAssistantSurfaces('career', { review: validSurface });
    expect(surfaces?.review).toMatchObject({ type: 'external-embed', title: 'Review', connection: 'haux' });
  });

  it('rejects a non-object block', () => {
    expect(() => parseAssistantSurfaces('career', 'nope')).toThrow(AssistantSurfaceConfigError);
    expect(() => parseAssistantSurfaces('career', [validSurface])).toThrow(AssistantSurfaceConfigError);
  });

  it('names the assistant and surface id in every failure', () => {
    try {
      parseAssistantSurfaces('career', { review: { type: 'wrong' } });
      throw new Error('expected AssistantSurfaceConfigError');
    } catch (err) {
      expect(err).toBeInstanceOf(AssistantSurfaceConfigError);
      expect((err as Error).message).toContain('career');
      expect((err as Error).message).toContain('review');
    }
  });
});

describe('parseAssistantSurface', () => {
  it('accepts the canonical review surface', () => {
    const surface = parseAssistantSurface('career', 'review', validSurface);
    expect(surface.deepLink?.value).toBe('eng-auto-ingress-{connectionId}');
    expect(surface.probe?.path).toBe('/api/gateway/surfaces/review/health');
  });

  it('rejects an unknown surface type', () => {
    expect(() => parseAssistantSurface('career', 'review', { ...validSurface, type: 'iframe' }))
      .toThrow(AssistantSurfaceConfigError);
  });

  it('rejects a missing or blank title', () => {
    expect(() => parseAssistantSurface('career', 'review', { ...validSurface, title: '' }))
      .toThrow(/"title"/);
    expect(() => parseAssistantSurface('career', 'review', { ...validSurface, title: '   ' }))
      .toThrow(/"title"/);
  });

  it('rejects a missing baseUrlEnv', () => {
    const { baseUrlEnv, ...withoutBaseUrl } = validSurface;
    expect(() => parseAssistantSurface('career', 'review', withoutBaseUrl)).toThrow(/"baseUrlEnv"/);
  });

  it('rejects a deepLink without the {connectionId} template variable', () => {
    // The v0.12 hook ingress opens eng-auto-ingress-<connectionId>; a deep
    // link that cannot carry the connection id would silently render the
    // wrong surface — the exact failure this contract replaces.
    expect(() => parseAssistantSurface('career', 'review', {
      ...validSurface,
      deepLink: { param: 'engagement', value: 'eng-auto-artifact-career' },
    })).toThrow(/\{connectionId\}/);
  });

  it('rejects a non-same-origin probe path', () => {
    expect(() => parseAssistantSurface('career', 'review', {
      ...validSurface,
      probe: { path: 'http://evil.internal/health' },
    })).toThrow(/same-origin/);
    expect(() => parseAssistantSurface('career', 'review', {
      ...validSurface,
      probe: { path: '//evil.internal/health' },
    })).toThrow(/same-origin/);
  });

  it('rejects a non-boolean popout', () => {
    expect(() => parseAssistantSurface('career', 'review', { ...validSurface, popout: 'yes' }))
      .toThrow(/"popout"/);
  });

  it('rejects non-string embed params', () => {
    expect(() => parseAssistantSurface('career', 'review', {
      ...validSurface,
      embed: { params: { embed: 1 } },
    })).toThrow(/"embed\.params\.embed"/);
  });
});
