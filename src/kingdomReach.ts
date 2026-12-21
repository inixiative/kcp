import { findProvider } from '@inixiative/integrations/catalog/findProvider';
import { providerSchema } from '@inixiative/integrations/contracts';
import { authorizingServerOrigin, SignetHttpError } from '@inixiative/signet';
import {
  type OwnerRef,
  ownerKey,
  ownerRefSchema,
  signetGrantSchema,
} from '@inixiative/signet/contracts';
import { z } from 'zod';
import { type ProviderFamily, providerFamilySchema } from './selectors';

const meSchema = z.object({
  id: z.uuid(),
  organizations: z.array(z.object({ id: z.uuid(), name: z.string() })),
  spaces: z.array(z.object({ id: z.uuid(), organizationId: z.uuid(), name: z.string() })),
  organizationUsers: z.array(z.object({ id: z.uuid(), organizationId: z.uuid() })),
  spaceUsers: z.array(z.object({ id: z.uuid(), organizationId: z.uuid(), spaceId: z.uuid() })),
});

const integrationSchema = ownerRefSchema.extend({
  id: z.uuid(),
  name: z.string(),
  provider: z.string().nullable(),
  enabled: z.boolean(),
  deletedAt: z.coerce.date().nullable(),
});

const resourceSchema = z.object({
  id: z.uuid(),
  integrationId: z.uuid(),
  name: z.string(),
  kind: z.string(),
  status: z.enum(['tracked', 'missing', 'untracked']),
});

const signetSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  recipientModel: z.string(),
  recipientUserId: z.uuid().nullable(),
  currentRevision: z.number().int(),
  expiresAt: z.coerce.date().nullable(),
  closedAt: z.coerce.date().nullable(),
  deletedAt: z.coerce.date().nullable(),
  grants: z.array(signetGrantSchema),
});

const listSchema = <TRow extends z.ZodType>(row: TRow) => z.object({ data: z.array(row) });

const batchAnswerSchema = z.object({
  data: z.object({ batch: z.array(z.array(z.object({ status: z.number(), body: z.unknown() }))) }),
});

export type ReachableOwner = {
  key: string;
  name: string;
  owner: OwnerRef;
  integrationsPath: string;
};
export type OwnerIntegration = z.infer<typeof integrationSchema>;
export type ReceivedSignet = z.infer<typeof signetSchema>;
export type KingdomReach = {
  userId: string;
  owners: ReachableOwner[];
  integrations: OwnerIntegration[];
  resources: z.infer<typeof resourceSchema>[];
  receivedSignets: ReceivedSignet[];
};

const everyRow = 'pageSize=10000';
const requestsPerRound = 50;
const refusedOwnerStatuses = new Set([403, 404]);

const ownersOf = (me: z.infer<typeof meSchema>): ReachableOwner[] => {
  const organizationName = (organizationId: string) =>
    me.organizations.find((organization) => organization.id === organizationId)?.name ??
    organizationId;
  const spaceName = (spaceId: string) =>
    me.spaces.find((space) => space.id === spaceId)?.name ?? spaceId;
  const reachableOwner = (
    owner: OwnerRef,
    name: string,
    integrationsPath: string,
  ): ReachableOwner => ({
    key: ownerKey(owner),
    name,
    owner,
    integrationsPath,
  });
  return [
    reachableOwner(
      { ownerModel: 'User', userId: me.id, organizationId: null, spaceId: null },
      'Personal',
      '/api/v1/me/integrations',
    ),
    ...me.organizationUsers.map((membership) =>
      reachableOwner(
        {
          ownerModel: 'OrganizationUser',
          userId: me.id,
          organizationId: membership.organizationId,
          spaceId: null,
        },
        `${organizationName(membership.organizationId)} (yours)`,
        `/api/v1/organizationUser/${membership.id}/integrations`,
      ),
    ),
    ...me.spaceUsers.map((membership) =>
      reachableOwner(
        {
          ownerModel: 'SpaceUser',
          userId: me.id,
          organizationId: membership.organizationId,
          spaceId: membership.spaceId,
        },
        `${organizationName(membership.organizationId)} / ${spaceName(membership.spaceId)} (yours)`,
        `/api/v1/spaceUser/${membership.id}/integrations`,
      ),
    ),
    ...me.organizations.map((organization) =>
      reachableOwner(
        {
          ownerModel: 'Organization',
          userId: null,
          organizationId: organization.id,
          spaceId: null,
        },
        organization.name,
        `/api/v1/organization/${organization.id}/integrations`,
      ),
    ),
    ...me.spaces.map((space) =>
      reachableOwner(
        {
          ownerModel: 'Space',
          userId: null,
          organizationId: space.organizationId,
          spaceId: space.id,
        },
        `${organizationName(space.organizationId)} / ${space.name}`,
        `/api/v1/space/${space.id}/integrations`,
      ),
    ),
  ];
};

/**
 * Reads what the person a Kingdom API token belongs to can reach: `GET /me`, then one batch of
 * every owner's integration list and the Signets issued to them, then one batch of each not-deleted
 * integration's resources. Every read is an ordinary Kingdom route; a user route takes a JWT or an
 * API token, not a Signet presentation.
 */
export async function fetchKingdomReach(
  url: string,
  apiToken: string,
  transport: typeof fetch = fetch,
): Promise<KingdomReach> {
  const base = authorizingServerOrigin(url);
  const headers = { authorization: `Bearer ${apiToken}`, accept: 'application/json' };
  const send = async (path: string, init: RequestInit = {}) => {
    const response = await transport(`${base}${path}`, {
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
      ...init,
      headers: { ...headers, ...(init.body ? { 'content-type': 'application/json' } : {}) },
    });
    if (response.ok) return response.json();
    await response.body?.cancel();
    throw new SignetHttpError(response.status, `Kingdom refused ${path}`);
  };
  const batch = async (paths: readonly string[]) => {
    const answers = [];
    for (let start = 0; start < paths.length; start += requestsPerRound) {
      const round = paths.slice(start, start + requestsPerRound);
      const answer = batchAnswerSchema.parse(
        await send('/api/v1/batch/execute', {
          method: 'POST',
          body: JSON.stringify({
            strategy: 'allowFailures',
            requests: [round.map((path) => ({ method: 'GET', path: `${path}?${everyRow}` }))],
          }),
        }),
      );
      answers.push(...(answer.data.batch[0] ?? []));
    }
    return answers;
  };
  const rowsOrNullWhenRefused = (
    answer: { status: number; body: unknown } | undefined,
    path: string,
  ): unknown[] | null => {
    if (!answer) throw new SignetHttpError(502, `Kingdom's batch left out ${path}`);
    if (refusedOwnerStatuses.has(answer.status)) return null;
    if (answer.status < 200 || answer.status >= 300)
      throw new SignetHttpError(answer.status, `Kingdom refused ${path}`);
    return z.object({ data: z.array(z.unknown()) }).parse(answer.body).data;
  };

  const me = meSchema.parse(z.object({ data: z.unknown() }).parse(await send('/api/v1/me')).data);
  const owners = ownersOf(me);
  const signetsPath = '/api/v1/me/signets/received';
  const firstPaths = [...owners.map((owner) => owner.integrationsPath), signetsPath];
  const firstAnswers = await batch(firstPaths);
  const ownerRows = owners.map((owner, index) =>
    rowsOrNullWhenRefused(firstAnswers[index], owner.integrationsPath),
  );
  const integrations = ownerRows.flatMap(
    (rows) => listSchema(integrationSchema).parse({ data: rows ?? [] }).data,
  );
  const reachedOwners = owners.filter((_owner, index) => ownerRows[index] !== null);
  const signets = listSchema(signetSchema).parse({
    data: rowsOrNullWhenRefused(firstAnswers[owners.length], signetsPath) ?? [],
  }).data;
  const notDeletedIntegrations = [
    ...new Map(
      integrations
        .filter((integration) => !integration.deletedAt)
        .map((integration) => [integration.id, integration]),
    ).values(),
  ];
  const resourcePaths = notDeletedIntegrations.map(
    (integration) => `/api/v1/integration/${integration.id}/integrationResources`,
  );
  const resourceAnswers = await batch(resourcePaths);
  const resources = resourcePaths.flatMap(
    (path, index) =>
      listSchema(resourceSchema).parse({
        data: rowsOrNullWhenRefused(resourceAnswers[index], path) ?? [],
      }).data,
  );
  return {
    userId: me.id,
    owners: reachedOwners,
    integrations: notDeletedIntegrations,
    resources,
    receivedSignets: signets,
  };
}

/** A Signet issued to the viewer that can still be enrolled. */
export const enrollableSignets = (reach: KingdomReach, now = new Date()) =>
  reach.receivedSignets.filter(
    (signet) =>
      signet.recipientModel === 'User' &&
      signet.recipientUserId === reach.userId &&
      !signet.closedAt &&
      !signet.deletedAt &&
      (!signet.expiresAt || signet.expiresAt > now),
  );

/** The integrations a Signet grants resources on, in first-seen order. */
export const signetIntegrationIds = (signet: ReceivedSignet) => [
  ...new Set(
    signet.grants.flatMap((grant) =>
      grant.resourceModel === 'Project' ? [] : [grant.integrationId],
    ),
  ),
];

/** The provider a received grant names for an integration the viewer cannot list (signet 0.31). */
const providerNamedByReceivedGrants = (reach: KingdomReach, integrationId: string) =>
  reach.receivedSignets
    .flatMap((signet) => signet.grants)
    .flatMap((grant) =>
      grant.resourceModel !== 'Project' && grant.integrationId === integrationId && grant.provider
        ? [grant.provider]
        : [],
    )[0];

/** The provider family KCP serves that an integration belongs to, by the integration catalog; null for any other. */
export function providerFamilyOfIntegration(
  reach: KingdomReach,
  integrationId: string,
): ProviderFamily | null {
  const provider =
    reach.integrations.find((item) => item.id === integrationId)?.provider ??
    providerNamedByReceivedGrants(reach, integrationId);
  const knownProvider = providerSchema.safeParse(provider);
  if (!knownProvider.success) return null;
  const parsed = providerFamilySchema.safeParse(
    findProvider(knownProvider.data)?.integrationFamily ?? knownProvider.data,
  );
  return parsed.success ? parsed.data : null;
}

export type MapIntegration = {
  id: string;
  name: string;
  provider: string | null;
  enabled: boolean;
  /** Signets this machine holds on it. */
  held: string[];
  resources: { id: string; name: string; kind: string }[];
};
export type MapOwner = {
  key: string;
  name: string;
  /** Null for integrations reached only through a held Signet, whose owner the viewer cannot read. */
  owner: OwnerRef | null;
  integrations: MapIntegration[];
};

const sharedWithYou = {
  key: 'shared',
  name: 'Shared with you',
  owner: null,
};

/** Owners → integrations, every owner the viewer can reach, with the Signets this machine holds. */
export function kingdomMap(reach: KingdomReach, heldSignetIds: ReadonlySet<string> = new Set()) {
  const heldOn = (integrationId: string) =>
    reach.receivedSignets
      .filter(
        (signet) =>
          heldSignetIds.has(signet.id) && signetIntegrationIds(signet).includes(integrationId),
      )
      .map((signet) => signet.id);
  const groups = new Map<string, MapOwner>(
    reach.owners.map(({ key, name, owner }) => [key, { key, name, owner, integrations: [] }]),
  );
  const listedIntegrationIds = new Set(reach.integrations.map((integration) => integration.id));
  const sharedIntegrationIds = [
    ...new Set(
      reach.receivedSignets
        .filter((signet) => heldSignetIds.has(signet.id))
        .flatMap(signetIntegrationIds)
        .filter((integrationId) => !listedIntegrationIds.has(integrationId)),
    ),
  ];
  for (const integration of reach.integrations) {
    const owner = ownerRefSchema.parse(integration);
    const key = ownerKey(owner);
    if (!groups.has(key)) groups.set(key, { key, name: key, owner, integrations: [] });
    groups.get(key)?.integrations.push({
      id: integration.id,
      name: integration.name,
      provider: integration.provider,
      enabled: integration.enabled,
      held: heldOn(integration.id),
      resources: reach.resources
        .filter(
          (resource) => resource.integrationId === integration.id && resource.status === 'tracked',
        )
        .map(({ id, name, kind }) => ({ id, name, kind })),
    });
  }
  const shared: MapOwner['integrations'] = sharedIntegrationIds.map((integrationId) => ({
    id: integrationId,
    name: providerNamedByReceivedGrants(reach, integrationId) ?? integrationId,
    provider: providerNamedByReceivedGrants(reach, integrationId) ?? null,
    enabled: true,
    held: heldOn(integrationId),
    resources: [],
  }));
  return shared.length
    ? [...groups.values(), { ...sharedWithYou, integrations: shared }]
    : [...groups.values()];
}

/** Compact text: one line per owner, then one indented line per integration. */
export function formatMap(owners: readonly MapOwner[]) {
  const lines: string[] = [];
  for (const group of owners) {
    lines.push(`${group.name}  ${group.key}`);
    if (!group.integrations.length) lines.push('  (no integrations)');
    for (const integration of group.integrations) {
      const flags = [
        integration.enabled ? null : 'disabled',
        integration.held.length ? `held ${integration.held.join(',')}` : null,
      ].filter(Boolean);
      lines.push(
        `  ${integration.provider ?? '-'}  ${integration.name}  -i ${integration.id}${flags.length ? `  [${flags.join('; ')}]` : ''}`,
      );
    }
  }
  return lines.join('\n');
}
