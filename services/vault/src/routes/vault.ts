import { Router } from 'express';
import { asyncHandler, healthRouter, Stage7Error } from '@stage7/shared';
import { EnvelopeEncryption } from '../encryption/envelopeEncryption';
import { SecretStore } from '../services/SecretStore';
import {
  AuthenticatedTenantContext,
  requireTenantContext,
  resolveRequestedTenant,
  assertTenantMatch,
  mayDesignateTenant,
} from '../utils/tenant';

const router: Router = Router();
const encryption = new EnvelopeEncryption();
const secretStore = new SecretStore(encryption);

router.use(healthRouter({ service: 'vault' }));

/**
 * The vault's encrypt/decrypt primitives operate at the master-key boundary, so
 * they are an internal capability, not a user endpoint. Only a service token
 * carrying a vault scope may reach them; a plain user token (or no identity at
 * all) is refused. This is what keeps /decrypt from being an open decryption
 * oracle over every tenant's ciphertext.
 */
function requireVaultServiceScope(context: AuthenticatedTenantContext): void {
  if (context.tokenType !== 'service' || !mayDesignateTenant(context)) {
    throw Stage7Error.forbidden('Vault encryption is restricted to service identities');
  }
}

router.post('/encrypt', asyncHandler(async (req, res) => {
  const context = await requireTenantContext(req);
  requireVaultServiceScope(context);
  const { plaintext } = req.body;

  if (!plaintext || typeof plaintext !== 'string') {
    throw Stage7Error.badRequest('Missing or invalid plaintext');
  }

  const encrypted = encryption.encrypt(plaintext);
  res.status(200).json(encrypted);
}));

router.post('/decrypt', asyncHandler(async (req, res) => {
  // A decryption oracle must never be reachable without a verified service
  // identity (see requireVaultServiceScope).
  const context = await requireTenantContext(req);
  requireVaultServiceScope(context);
  const { ciphertext, keyId, version } = req.body;

  if (!ciphertext) {
    throw Stage7Error.badRequest('Missing ciphertext');
  }

  const decrypted = encryption.decrypt({
    ciphertext,
    keyId: keyId || 'master-key',
    version: version || 1,
    createdAt: Date.now(),
  });

  res.status(200).json({ plaintext: decrypted });
}));

router.get('/discovery', asyncHandler(async (req, res) => {
  // Discovery lists secret metadata, so it requires a verified identity. It
  // never falls back to a default tenant for an anonymous caller — that would
  // enumerate one tenant's secrets to anyone who can reach the service.
  const context = await requireTenantContext(req);
  const requestedTenant = typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined;
  const tenantId = resolveRequestedTenant(context, requestedTenant);
  const secrets = await secretStore.listSecrets(tenantId);
  res.json({
    tenantId,
    authenticated: true,
    secrets,
  });
}));

router.get('/secrets', asyncHandler(async (req, res) => {
  const context = await requireTenantContext(req);
  const requestedTenant = typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined;
  const tenantId = resolveRequestedTenant(context, requestedTenant);
  const secrets = await secretStore.listSecrets(tenantId);
  res.json({ secrets, tenantId });
}));

router.post('/secrets', asyncHandler(async (req, res) => {
  const context = await requireTenantContext(req);
  const { name, plaintext, tenantId } = req.body;

  if (!name || typeof name !== 'string') {
    throw Stage7Error.badRequest('Missing or invalid name');
  }
  if (!plaintext || typeof plaintext !== 'string') {
    throw Stage7Error.badRequest('Missing or invalid plaintext');
  }
  const resolvedTenantId = assertTenantMatch(context, tenantId);

  const existing = await secretStore.getSecretByName(name, resolvedTenantId);
  if (existing) {
    const updated = await secretStore.updateSecret(existing.id, plaintext);
    if (!updated) throw Stage7Error.notFound('Secret not found');
    res.status(200).json({ ...updated, existed: true, reconciled: true });
    return;
  }

  const ensured = await secretStore.ensureSecret(name, plaintext, resolvedTenantId);
  if (ensured.existed) {
    res.status(200).json({ ...ensured.secret, existed: true, reconciled: true });
    return;
  }
  res.status(201).json({ ...ensured.secret, existed: false });
}));

router.put('/secrets/name/:name', asyncHandler(async (req, res) => {
  const context = await requireTenantContext(req);
  const { name } = req.params;
  const { plaintext, tenantId } = req.body;

  if (!name) throw Stage7Error.badRequest('Missing or invalid name');
  if (typeof plaintext !== 'string' || !plaintext) {
    throw Stage7Error.badRequest('Missing or invalid plaintext');
  }
  const resolvedTenantId = assertTenantMatch(context, tenantId);

  const existing = await secretStore.getSecretByName(name, resolvedTenantId);
  if (existing) {
    const updated = await secretStore.updateSecret(existing.id, plaintext);
    if (!updated) throw Stage7Error.notFound('Secret not found');
    res.json({ ...updated, existed: true, reconciled: true });
    return;
  }

  const ensured = await secretStore.ensureSecret(name, plaintext, resolvedTenantId);
  if (ensured.existed) {
    const updated = await secretStore.updateSecret(ensured.secret.id, plaintext);
    if (updated) {
      res.json({ ...updated, existed: true, reconciled: true });
      return;
    }
  }
  res.status(201).json({ ...ensured.secret, existed: false });
}));

router.get('/secrets/:id', asyncHandler(async (req, res) => {
  const context = await requireTenantContext(req);
  const { id } = req.params;
  const requestedTenant = typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined;
  const tenantId = resolveRequestedTenant(context, requestedTenant);
  const secret = await secretStore.getSecret(id, tenantId);

  if (!secret) {
    throw Stage7Error.notFound('Secret not found');
  }

  res.json({
    id: secret.id,
    name: secret.name,
    tenantId: secret.tenantId,
    createdAt: secret.createdAt,
    updatedAt: secret.updatedAt,
  });
}));

router.get('/secrets/:id/decrypt', asyncHandler(async (req, res) => {
  const context = await requireTenantContext(req);
  const { id } = req.params;
  const requestedTenant = typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined;
  const tenantId = resolveRequestedTenant(context, requestedTenant);
  const plaintext = await secretStore.decryptSecret(id, tenantId);

  if (plaintext === undefined) {
    throw Stage7Error.notFound('Secret not found');
  }

  res.json({ plaintext });
}));

router.get('/secrets/name/:name', asyncHandler(async (req, res) => {
  const context = await requireTenantContext(req);
  const { name } = req.params;
  const requestedTenant = typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined;
  const tenantId = resolveRequestedTenant(context, requestedTenant);
  const secret = await secretStore.getSecretByName(name, tenantId);

  if (!secret) {
    throw Stage7Error.notFound('Secret not found');
  }

  res.json({
    id: secret.id,
    name: secret.name,
    tenantId: secret.tenantId,
    createdAt: secret.createdAt,
    updatedAt: secret.updatedAt,
  });
}));

router.get('/secrets/name/:name/decrypt', asyncHandler(async (req, res) => {
  const context = await requireTenantContext(req);
  const { name } = req.params;
  const requestedTenant = typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined;
  const tenantId = resolveRequestedTenant(context, requestedTenant);
  const secret = await secretStore.getSecretByName(name, tenantId);

  if (!secret) {
    throw Stage7Error.notFound('Secret not found');
  }

  const plaintext = await secretStore.decryptSecret(secret.id, tenantId);

  if (plaintext === undefined) {
    throw Stage7Error.notFound('Secret not found');
  }

  res.json({ plaintext, id: secret.id });
}));

router.post('/secrets/ensure', asyncHandler(async (req, res) => {
  const context = await requireTenantContext(req);
  const { name, plaintext, tenantId } = req.body;

  if (!name || typeof name !== 'string') {
    throw Stage7Error.badRequest('Missing or invalid name');
  }
  const resolvedTenantId = assertTenantMatch(context, tenantId);

  const existing = await secretStore.getSecretByName(name, resolvedTenantId);
  if (existing) {
    res.json({
      id: existing.id,
      name: existing.name,
      tenantId: existing.tenantId,
      createdAt: existing.createdAt,
      updatedAt: existing.updatedAt,
      existed: true,
      reconciled: false,
    });
    return;
  }

  if (typeof plaintext !== 'string') {
    throw Stage7Error.badRequest('Missing or invalid plaintext');
  }

  const ensured = await secretStore.ensureSecret(name, plaintext, resolvedTenantId);
  if (ensured.existed) {
    res.status(200).json({ ...ensured.secret, existed: true, reconciled: true });
    return;
  }
  res.status(201).json({ ...ensured.secret, existed: false });
}));

router.delete('/secrets/:id', asyncHandler(async (req, res) => {
  const context = await requireTenantContext(req);
  const { id } = req.params;
  const deleted = await secretStore.deleteSecret(id, context.tenantId);

  if (!deleted) {
    throw Stage7Error.notFound('Secret not found');
  }

  res.status(204).send();
}));

export { secretStore };
export default router;
