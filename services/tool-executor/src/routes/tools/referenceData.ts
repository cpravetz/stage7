import { toolSchema, pluginGenerationSchema, credentialSubmissionSchema, checkpointAnswerSchema, getRequestedExecutionId } from './helpers'
import { Router, Request, Response, NextFunction } from "express"
import rateLimit from "express-rate-limit"
import { z } from "zod"
import { Tool, PluginGenerationRequest, PluginGenerationResult, CredentialRequiredError, ConfirmationRequiredError, ApprovalSummary } from "../../types"
import { createToolSchema } from "../../types/manifest"
import { ToolNotFoundError, ValidationError } from "../../utils/errors"
import { asyncHandler, requestTenantId, requestUserId, requireTenantContext, userScopedRoot } from "@stage7/shared"
import logger from "../../utils/logger"
import { toolRegistry as registry, executor, pluginGenerator as generator } from "../../utils/sharedInstance"
import { readFile, readdir } from "fs/promises"
import { join, basename } from "path"
import { mcpToolExecutive } from "../../services/MCPToolExecutive"
import { renderPermissionPrompt } from "../../services/ToolPermissionService"
import { listVaultSecretNames } from "../../services/PluginGenerator"
import { resolvePersistenceRoot } from "../../utils/persistenceRoot"
import { loadSkillStoreRecord, listSkillStoreKeys, SKILL_STORE_COLLECTION } from "../../services/skillStoreRecords"
const referenceDataLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
})

/**
 * The reverse identity gap: the caller HAS an owner, their scope holds nothing
 * for this source, yet deployment-scoped data exists — the signature of a save
 * that landed ownerless (an identity-less run) or under a different identity.
 * The deployment data is never returned (isolation, OD-25 D2); the warning makes
 * the mismatch diagnosable instead of reading as "no data yet".
 */
const warnOnOwnerScopedEmptyWhileDeploymentDataExists = async (
  sourceId: string,
  owner: string,
  deploymentScopeHasData: () => Promise<boolean>,
): Promise<void> => {
  try {
    if (await deploymentScopeHasData()) {
      logger.warn(
        { sourceId, owner },
        'Reference picker read empty for its owner while deployment-scoped data exists for this source — a save landed outside the reader\'s scope (owner mismatch); returning empty rather than cross-scope data',
      )
    }
  } catch (err) {
    // A diagnostic that cannot run must not break the picker response.
    logger.debug({ err, sourceId }, 'Deployment-scope probe failed')
  }
}

export interface ReferenceOption { value: string; label: string; detail?: string; url?: string }

const referenceStoreKeys: Record<string, string[]> = {
  'career-job-discovery-fit-ranking': ['listings/default'],
  'hotel-rooms': ['room_statuses'],
  'hotel-tasks': ['housekeeping_tasks', 'maintenance_work_orders'],
  'hotel-inventory-items': ['hotel_inventory'],
};
const referenceValueFields: Record<string, string> = {
  'event-attendees': 'guestId', 'event-tickets': 'ticketType', 'event-tables': 'tableId',
  'event-sessions': 'sessionId', 'event-vendors': 'vendorId', 'event-contracts': 'contractId', 'event-payments': 'paymentId',
  'hotel-properties': 'propertyId', 'hotel-rooms': 'roomId', 'hotel-staff': 'staffId',
  'hotel-tasks': 'taskId', 'hotel-issues': 'issueId', 'hotel-guests': 'guestId',
  'hotel-reservations': 'reservationId', 'hotel-guest-requests': 'requestId',
  'hotel-communication-templates': 'templateId', 'hotel-inventory-items': 'itemId',
  'healthcare-referrals': 'referralId', 'healthcare-message-templates': 'templateId',
};

export function referenceOptions(rows: unknown[], valueField = 'id'): ReferenceOption[] {
  const options = new Map<string, ReferenceOption>();
  const text = (row: Record<string, unknown>, keys: string[]): string => {
    for (const key of keys) if (typeof row[key] === 'string' && row[key].trim()) return row[key].trim();
    return '';
  };
  for (const raw of rows) {
    if (typeof raw === 'string' || typeof raw === 'number') {
      const value = String(raw);
      if (value && !options.has(value)) options.set(value, { value, label: value });
      continue;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const row = raw as Record<string, unknown>;
    const value = text(row, [valueField, 'value', 'id', 'title', 'name']);
    if (!value) continue;
    const title = text(row, ['label', 'title', 'name']) || value;
    const company = text(row, ['company', 'organisation', 'organization']);
    const detail = text(row, ['location', 'detail']) || undefined;
    const url = text(row, ['applyUrl', 'url', 'href', 'link', 'sourceUrl']);
    const option = { value, label: company && company !== title ? `${title} — ${company}` : title, ...(detail ? { detail } : {}), ...(/^https?:\/\//i.test(url) ? { url } : {}) };
    if (!options.has(value) || !options.get(value)?.url) options.set(value, option);
  }
  return [...options.values()];
}

function referenceResponse(sourceId: string, listings: unknown[], workspaceId?: string, valueField?: string) {
  return { success: true, data: { listings, options: referenceOptions(listings, valueField), source: sourceId, workspaceId } };
}

const router: Router = Router()

export async function referenceData(sourceId: string, owner: string | undefined, tenantId: string | undefined, workspaceId?: string, filter?: string, valueField?: string) {
    const safeSourceId = basename(sourceId).replace(/[^a-zA-Z0-9_-]/g, '')
    // Base root: same resolution rule as the executors (utils/persistenceRoot.ts)
    // from D3 — the old /tmp/career fallback pointed at a directory nothing
    // ever wrote. Per-user storage scoping (OD-25 D2): the shared resolver
    // appends the same users/<userId> segment the runtime env injection uses,
    // so a picker reads the bytes its own user's runs wrote. With a user on
    // the request, the deployment-scoped probe paths below are skipped
    // entirely — they hold cross-user data and returning any of it would
    // break isolation.
    // The tenant scope rides alongside the owner (multi-tenancy): a picker read
    // never returns another tenant's records, and the canonical layer is queried
    // with the same tenant its writers stamped.
    // An identity-less picker read is the shape that produces "save succeeded, picker
    // empty": the save lands under the run's user while this read silently serves the
    // deployment scope, which user-scoped stores never enter. The data returned is still
    // correct per the isolation rules — but the gap is named, not silent.
    if (!owner) {
      logger.warn(
        { sourceId },
        'Reference picker read without an owner identity — serving deployment-scoped data only; user-scoped saves will not appear here (is the caller going through the gateway, which stamps x-stage7-user-id from the verified token?)',
      )
    }
    const careerHome = userScopedRoot(
      process.env.ASSISTANT_HOME || resolvePersistenceRoot(),
      owner,
    )

    if (!safeSourceId) {
      return referenceResponse(sourceId, [], workspaceId, valueField)
    }

    // OD-25 D6: the canonical read comes from the skill-store layer first (the
    // Mongo-backed copy via its API shape, local mirror second), so the
    // save-then-select round-trip needs no special-case seeding. The raw-file
    // probes below are demoted to a last-resort fallback for stores that were
    // only ever written as bare files.
    if (safeSourceId === 'career-resume-template-manager') {
      let templates: unknown[] = []
      const canonical = await loadSkillStoreRecord(SKILL_STORE_COLLECTION, 'templates', owner, tenantId)
      const canonicalData = canonical ? canonical.data : undefined
      if (Array.isArray(canonicalData) && canonicalData.length > 0) {
        templates = canonicalData
      } else if (canonicalData && typeof canonicalData === 'object') {
        const wrapped = canonicalData as Record<string, unknown>
        const unwrapped = wrapped.templates ?? wrapped.items ?? []
        if (Array.isArray(unwrapped) && unwrapped.length > 0) templates = unwrapped
      }
      if (templates.length === 0) {
        const templatePaths = [
          join(careerHome, 'templates.json'),
          // Shared probes only for ownerless (service) callers — never for a
          // user-scoped read, which must not see cross-user data.
          ...(owner ? [] : [
            join('/tmp', 'stage7-store', 'templates.json'),
            join('/tmp', 'career', 'templates.json'),
          ]),
        ]
        for (const tp of templatePaths) {
          try {
            const fileContent = await readFile(tp, 'utf-8')
            const data = JSON.parse(fileContent)
            if (Array.isArray(data)) templates = data
            else if (data && typeof data === 'object') templates = (data as any).templates || (data as any).items || []
            if (templates.length > 0) break
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
              logger.warn({ err, sourceId, path: tp }, 'Failed to read template store')
            }
          }
        }
      }
      let filtered = templates
      if (filter && filter.startsWith('type=')) {
        const filterType = filter.slice(5)
        if (!/^[a-zA-Z0-9_-]+$/.test(filterType)) {
          logger.warn({ filterType }, 'Invalid filter type')
        } else {
          filtered = templates.filter((t) => t && typeof t === 'object' && (((t as any).type === filterType) || ((t as any).kind === filterType) || (filterType === 'cover-letter' && (t as any).kind === 'cover_letter')))
        }
      }
      const listings = filtered.map((t) => ({
        value: (t as any).id || (t as any).name,
        label: (t as any).name || (t as any).id,
        type: (t as any).type || (t as any).kind,
        tags: (t as any).tags || [],
      }))
      if (owner && listings.length === 0) {
        await warnOnOwnerScopedEmptyWhileDeploymentDataExists(sourceId, owner, async () =>
          Boolean(await loadSkillStoreRecord(SKILL_STORE_COLLECTION, 'templates', undefined, tenantId)))
      }
      return referenceResponse(sourceId, listings, workspaceId, valueField || 'value')
    }

    // Career profiles (OD-24 D1): the canonical profiles/<profileId> store written by
    // Profile Intake and migrated read-through from the legacy profilePath keys. Each
    // saved profile becomes one option: value is the profileId the skills submit, the
    // label is the person (personal.name) or the headline when the name is absent.
    // OD-25 D6: the canonical read goes through the skill-store layer; the raw
    // per-id file probes are the last-resort fallback.
    if (safeSourceId === 'career-profiles') {
      const seenProfileIds = new Set<string>()
      const profiles: Array<{ value: string; label: string }> = []

      // Canonical: list keys under profiles/ and load each wrapper record.
      const profileKeys = await listSkillStoreKeys(SKILL_STORE_COLLECTION, owner, 'profiles/', tenantId)
      for (const storeKey of profileKeys) {
        const profileId = storeKey.slice('profiles/'.length)
        if (!profileId || seenProfileIds.has(profileId)) continue
        const record = await loadSkillStoreRecord(SKILL_STORE_COLLECTION, storeKey, owner, tenantId)
        const data = record ? record.data : undefined
        if (!data || typeof data !== 'object' || Array.isArray(data)) continue
        const personal = (data as { personal?: { name?: unknown; headline?: unknown } }).personal
        const name = typeof personal?.name === 'string' ? personal.name.trim() : ''
        const headline = typeof personal?.headline === 'string' ? personal.headline.trim() : ''
        const label = name || headline || profileId
        seenProfileIds.add(profileId)
        profiles.push({ value: profileId, label })
      }

      // Last-resort fallback: the raw per-id files under the user's home.
      if (profiles.length === 0) {
        const profilePaths = [
          join(careerHome, 'profiles'),
          // Ownerless (service) callers only — see the template probes above.
          ...(owner ? [] : [join('/tmp', 'stage7-store', 'profiles')]),
        ]
        for (const dirPath of profilePaths) {
          let entries: string[]
          try {
            entries = (await readdir(dirPath))
              .filter((f) => f.endsWith('.json'))
              .sort()
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
              logger.warn({ err, sourceId, path: dirPath }, 'Failed to read profiles store directory')
            }
            continue
          }
          for (const entry of entries) {
            const profileId = entry.replace(/\.json$/, '')
            if (seenProfileIds.has(profileId)) continue
            try {
              const data = JSON.parse(await readFile(join(dirPath, entry), 'utf-8'))
              if (!data || typeof data !== 'object' || Array.isArray(data)) continue
              const personal = (data as { personal?: { name?: unknown; headline?: unknown } }).personal
              const name = typeof personal?.name === 'string' ? personal.name.trim() : ''
              const headline = typeof personal?.headline === 'string' ? personal.headline.trim() : ''
              const label = name || headline || profileId
              seenProfileIds.add(profileId)
              profiles.push({ value: profileId, label })
            } catch (err) {
              logger.warn({ err, sourceId, path: join(dirPath, entry) }, 'Failed to read profile store file')
            }
          }
          // The ASSISTANT_HOME copy is authoritative; only fall through to the shared
          // collection store when it yielded nothing.
          if (profiles.length > 0) break
        }
      }
      if (owner && profiles.length === 0) {
        await warnOnOwnerScopedEmptyWhileDeploymentDataExists(sourceId, owner, async () =>
          (await listSkillStoreKeys(SKILL_STORE_COLLECTION, undefined, 'profiles/', tenantId)).length > 0)
      }
      return referenceResponse(sourceId, profiles, workspaceId, valueField || 'value')
    }

    // Scriptwriting cast (OD-24 D1): the shared characters/<scriptId> rosters written by
    // the Scene, Beat & Dialogue Copilot on save. Each saved character record is one
    // option, valued by name so a picked name is the cue the dialogue writer uses.
    // OD-25 D6: the picker now declares its script via x-referenceFilterField and
    // arrives here as ?filter=scriptId=<id>, so this source reads exactly the one
    // roster the picker asked for — the cross-script aggregation is gone on purpose
    // (reversed, per the spec): a cast list is per-script data, and pooling every
    // script's roster offered characters the active script never had. Without a
    // declared script the source returns an empty list. The canonical read goes
    // through the skill-store layer; the raw roster-file probe is the last-resort
    // fallback.
    if (safeSourceId === 'scriptwriting-characters') {
      const characters: Array<{ value: string; label: string }> = []
      const filterMatch = /^scriptId=([A-Za-z0-9._-]+)$/.exec(filter || '')
      const filterScriptId = filterMatch ? filterMatch[1] : ''

      if (filterScriptId) {
        const rosterKey = `characters/${filterScriptId}`
        const canonical = await loadSkillStoreRecord(SKILL_STORE_COLLECTION, rosterKey, owner, tenantId)
        const roster = canonical && Array.isArray(canonical.data) ? canonical.data : []
        for (const record of roster) {
          if (!record || typeof record !== 'object') continue
          const recordName = (record as { name?: unknown }).name
          const name = typeof recordName === 'string' ? recordName.trim() : ''
          if (!name) continue
          characters.push({ value: name, label: name })
        }

        // Last-resort fallback: the raw per-script roster file in the user's home.
        if (characters.length === 0) {
          try {
            const data = JSON.parse(await readFile(join(careerHome, 'characters', `${filterScriptId}.json`), 'utf-8'))
            if (Array.isArray(data)) {
              for (const record of data) {
                if (!record || typeof record !== 'object') continue
                const recordName = (record as { name?: unknown }).name
                const name = typeof recordName === 'string' ? recordName.trim() : ''
                if (!name) continue
                characters.push({ value: name, label: name })
              }
            }
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
              logger.warn({ err, sourceId, path: filterScriptId }, 'Failed to read characters store file')
            }
          }
        }
      }

      if (owner && characters.length === 0 && filterScriptId) {
        const rosterKey = `characters/${filterScriptId}`
        await warnOnOwnerScopedEmptyWhileDeploymentDataExists(sourceId, owner, async () =>
          Boolean(await loadSkillStoreRecord(SKILL_STORE_COLLECTION, rosterKey, undefined, tenantId)))
      }
      return referenceResponse(sourceId, characters, workspaceId, valueField || 'value')
    }

    // OD-25 D6: the canonical read goes through the skill-store layer first —
    // the flat `listings/default` key the career skills write, then the source
    // id itself — and the raw-file probes are demoted to last-resort fallback.
    let listings: unknown[] = []
    const canonicalKeys = [...(referenceStoreKeys[safeSourceId] ?? []), safeSourceId]
    const optionValueField = valueField || referenceValueFields[safeSourceId] || 'id'
    for (const storeKey of canonicalKeys) {
      if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(storeKey)) continue
      const canonical = await loadSkillStoreRecord(SKILL_STORE_COLLECTION, storeKey, owner, tenantId)
      const canonicalData = canonical ? canonical.data : undefined
      if (Array.isArray(canonicalData) && canonicalData.length > 0) {
        listings = canonicalData
        break
      }
      if (canonicalData && typeof canonicalData === 'object') {
        const wrapped = canonicalData as Record<string, unknown>
        const unwrapped =
          wrapped.listings ?? wrapped.items ??
          wrapped.ranked ?? wrapped.results ?? wrapped.records ?? wrapped.data ?? []
        if (Array.isArray(unwrapped) && unwrapped.length > 0) {
          listings = unwrapped
          break
        }
      }
    }

    if (listings.length === 0) {
      const candidatePaths = [
        ...canonicalKeys.map((key) => join(careerHome, `${key}.json`)),
        // Ownerless (service) callers only: these deployment-scoped probes can
        // hold any user's data, so a user-scoped read never touches them.
        ...(owner ? [] : [
          join('/tmp', safeSourceId, 'data.json'),
          join('/tmp', 'stage7-store', `${safeSourceId}.json`),
          join('/tmp', `${safeSourceId}.json`),
          join(process.cwd(), 'store', `${safeSourceId}.json`),
        ]),
      ]

      for (const path of candidatePaths) {
        try {
          const fileContent = await readFile(path, 'utf-8')
          const data = JSON.parse(fileContent)
          if (Array.isArray(data)) {
            listings = data
          } else if (data && typeof data === 'object') {
            listings = (data as any).listings || (data as any).items || (data as any).ranked || (data as any).results || (data as any).records || (data as any).data || []
          }
          if (Array.isArray(listings) && listings.length > 0) {
            break
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            logger.warn({ err, sourceId, path }, 'Failed to read reference data file candidate')
          }
        }
      }
    }

    if (owner && listings.length === 0) {
      await warnOnOwnerScopedEmptyWhileDeploymentDataExists(sourceId, owner, async () => {
        for (const storeKey of canonicalKeys) {
          if (await loadSkillStoreRecord(SKILL_STORE_COLLECTION, storeKey, undefined, tenantId)) return true
        }
        return false
      })
    }

    return referenceResponse(sourceId, Array.isArray(listings) ? listings : [], workspaceId, optionValueField)
}

router.get('/tools/reference-data/:sourceId', referenceDataLimiter, asyncHandler(async (req: Request, res: Response) => {
  const value = (field: unknown): string | undefined => typeof field === 'string' ? field : undefined;
  res.json(await referenceData(req.params.sourceId, requestUserId(req), requestTenantId(req),
    value(req.query.workspaceId), value(req.query.filter), value(req.query.valueField)));
}))

export default router
