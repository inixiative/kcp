import { join } from 'node:path';
import { generateSignetKey, installationPaths, writePrivateJson } from '@inixiative/signet';
import type { OwnerRef } from '@inixiative/signet/contracts';

export const id = (n: number) => `01a196f0-a68e-7d81-a8cd-${String(n).padStart(12, '0')}`;
export const token43 = (seed: string) => seed.repeat(43).slice(0, 43);
export const viewer = id(500);
export const tribe = id(501);

export const orgOwner = (organizationId: string): OwnerRef => ({
  ownerModel: 'Organization',
  userId: null,
  organizationId,
  spaceId: null,
});

const later = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

export const credentials = () => ({
  enrollmentId: id(900),
  lifecycle: 'ongoing' as const,
  taskId: null,
  accessToken: `kingdom_${token43('a')}`,
  renewalCredential: `signet_renew_${token43('b')}`,
  expiresAt: later(1),
  renewalExpiresAt: later(300),
  idleExpiresAt: later(30),
  tokenType: 'DPoP' as const,
});

/** Writes a device key and one held Signet credential under `home` for `url`. */
export async function holdSignet(
  home: string,
  url: string,
  signet: { signetId: string; owner?: OwnerRef; idleExpiresAt?: string },
) {
  const { directory, keyFile } = installationPaths(home, url);
  await writePrivateJson(keyFile, generateSignetKey());
  const credentialFile = join(directory, `signet-${signet.signetId}.json`);
  await writePrivateJson(credentialFile, { ...credentials(), ...signet, url, keyFile });
  return { credentialFile, keyFile, directory };
}

/**
 * An `access/describe` answer for a Signet with one resource on each integration named (a Signet
 * has no integration of its own; each resource names its own).
 */
export const description = (signet: {
  signetId: string;
  resources: { integrationId: string; provider: string; resourceId: string }[];
}) => ({
  signetId: signet.signetId,
  name: 'Agent access',
  expiresAt: null,
  lifecycle: 'ongoing',
  taskId: null,
  currentRevision: 1,
  remainingRequests: null,
  operations: [
    {
      key: 'logs.read',
      name: 'Read logs',
      resources: signet.resources.map((resource) => ({
        id: resource.resourceId,
        name: 'api',
        kind: 'service',
        integrationId: resource.integrationId,
        provider: resource.provider,
      })),
    },
  ],
  holder: null,
});

/** One live grant view of a Signet, on a resource of `integrationId`. */
export const grant = (integrationId: string) => ({
  id: Bun.randomUUIDv7(),
  resourceModel: 'IntegrationResource',
  integrationResourceId: Bun.randomUUIDv7(),
  kind: 'service',
  integrationId,
  full: true,
});

const receivedSignet = (n: number, name: string, integrationId: string, overrides = {}) => ({
  id: id(n),
  name,
  recipientModel: 'User',
  recipientUserId: viewer,
  recipientIntegrationId: null,
  currentRevision: 1,
  expiresAt: null,
  closedAt: null,
  deletedAt: null,
  grants: [grant(integrationId)],
  ...overrides,
});

const tribeIntegration = (n: number, name: string, provider: string, deletedAt: string | null) => ({
  id: id(n),
  name,
  provider,
  enabled: true,
  deletedAt,
  ...orgOwner(tribe),
});

/**
 * The `data` of each Kingdom route KCP reads, by path: the viewer is a member of Tribe, Tribe has
 * a Railway, a GitHub organization, a Gmail and a deleted integration, and five Signets were issued
 * to the viewer or someone else.
 */
export const kingdomReads = (): Record<string, unknown> => ({
  '/api/v1/me': {
    id: viewer,
    email: 'aron@example.com',
    organizations: [{ id: tribe, name: 'Tribe' }],
    spaces: [],
    organizationUsers: [],
    spaceUsers: [],
  },
  '/api/v1/me/integrations': [],
  [`/api/v1/organization/${tribe}/integrations`]: [
    tribeIntegration(1, 'Tribe Railway', 'railway', null),
    tribeIntegration(3, 'Tribe GitHub', 'githubOrganization', null),
    tribeIntegration(5, 'Tribe Gmail', 'gmail', null),
    tribeIntegration(2, 'Old', 'githubOrganization', new Date().toISOString()),
  ],
  '/api/v1/me/signets/received': [
    receivedSignet(11, 'Railway for Aron', id(1), { currentRevision: 3 }),
    receivedSignet(14, 'GitHub for Aron', id(3)),
    receivedSignet(15, 'Gmail for Aron', id(5)),
    receivedSignet(12, 'Revoked', id(1), { deletedAt: new Date().toISOString() }),
    receivedSignet(13, 'Someone else', id(1), { recipientUserId: id(600) }),
  ],
  [`/api/v1/integration/${id(1)}/integrationResources`]: [
    {
      id: id(21),
      integrationId: id(1),
      name: 'api',
      kind: 'service',
      status: 'tracked',
      externalId: 'x',
    },
    {
      id: id(22),
      integrationId: id(1),
      name: 'old',
      kind: 'service',
      status: 'untracked',
      externalId: 'y',
    },
  ],
  [`/api/v1/integration/${id(3)}/integrationResources`]: [],
  [`/api/v1/integration/${id(5)}/integrationResources`]: [],
});

const answerOne = (reads: Record<string, unknown>, path: string) =>
  Object.hasOwn(reads, path)
    ? { status: 200, body: { data: reads[path] } }
    : { status: 403, body: { message: 'refused' } };

/**
 * Answers a Kingdom read from `reads`: a `GET` of a known path, or `POST /batch/execute`, each
 * subrequest answered the same way. Null for any other request.
 */
export const answerKingdomRead = (
  request: { method: string; path: string; body: unknown },
  reads: Record<string, unknown>,
) => {
  if (request.method === 'GET' && Object.hasOwn(reads, request.path))
    return Response.json({ data: reads[request.path] });
  if (request.method !== 'POST' || request.path !== '/api/v1/batch/execute') return null;
  const { requests } = request.body as { requests: { path: string }[][] };
  return Response.json({
    data: {
      batch: requests.map((round) =>
        round.map(({ path }) => answerOne(reads, new URL(path, 'http://kingdom').pathname)),
      ),
    },
  });
};
