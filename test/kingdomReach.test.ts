import { describe, expect, test } from 'bun:test';
import {
  enrollableSignets,
  fetchKingdomReach,
  formatMap,
  kingdomMap,
  providerFamilyOfIntegration,
} from '../src/kingdomReach';
import { answerKingdomRead, grant, id, kingdomReads, orgOwner, tribe, viewer } from './fixtures';

const kingdomAt = (reads = kingdomReads()) => {
  const seen: { method: string; path: string; authorization: string | null; body: unknown }[] = [];
  const transport = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    seen.push({
      method,
      path,
      authorization: new Headers(init?.headers).get('authorization'),
      body,
    });
    return answerKingdomRead({ method, path, body }, reads) ?? new Response('no', { status: 404 });
  }) as typeof fetch;
  return { seen, transport };
};

const reach = () => {
  const { transport } = kingdomAt();
  return fetchKingdomReach('http://localhost:4100', 'test_user_token', transport);
};

describe('kingdom reach', () => {
  test('reads /me, then one batch of owner lists and received Signets, then one of resources', async () => {
    const { seen, transport } = kingdomAt();
    const read = await fetchKingdomReach('http://localhost:4100', 'test_user_token', transport);
    expect(seen.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'GET /api/v1/me',
      'POST /api/v1/batch/execute',
      'POST /api/v1/batch/execute',
    ]);
    expect(seen.every((call) => call.authorization === 'Bearer test_user_token')).toBe(true);
    const firstBatch = seen[1]?.body as { requests: { path: string }[][] };
    expect(firstBatch.requests[0]?.map(({ path }) => path.split('?')[0])).toEqual([
      '/api/v1/me/integrations',
      `/api/v1/organization/${tribe}/integrations`,
      '/api/v1/me/signets/received',
    ]);
    expect(read.userId).toBe(viewer);
    expect(read.integrations.map((integration) => integration.id)).toEqual([id(1), id(3), id(5)]);
  });
  test('an owner whose list Kingdom refuses is left out; any other failure throws', async () => {
    const reads = kingdomReads();
    delete reads[`/api/v1/organization/${tribe}/integrations`];
    const { transport } = kingdomAt(reads);
    const read = await fetchKingdomReach('http://localhost:4100', 'test_user_token', transport);
    expect(read.owners.map((owner) => owner.name)).toEqual(['Personal']);
    const refused = (async () => new Response('nope', { status: 401 })) as unknown as typeof fetch;
    await expect(
      fetchKingdomReach('http://localhost:4100', 'test_user_token', refused),
    ).rejects.toThrow(/\(401\)/);
  });
  test('enrollable: issued to the viewer, not revoked, closed or expired', async () => {
    expect(enrollableSignets(await reach()).map((signet) => signet.id)).toEqual([
      id(11),
      id(14),
      id(15),
    ]);
  });
  test("a provider's family comes from the integration catalog; families KCP doesn't serve are null", async () => {
    const read = await reach();
    expect(providerFamilyOfIntegration(read, id(1))).toBe('railway');
    expect(providerFamilyOfIntegration(read, id(3))).toBe('github');
    expect(providerFamilyOfIntegration(read, id(5))).toBeNull();
    expect(providerFamilyOfIntegration(read, id(99))).toBeNull();
  });
  test('a Signet on an integration the viewer cannot list takes its provider from the grant, and maps under Shared with you', async () => {
    const reads = kingdomReads();
    const received = reads['/api/v1/me/signets/received'] as Record<string, unknown>[];
    reads['/api/v1/me/signets/received'] = [
      ...received,
      {
        ...received[0],
        id: id(16),
        name: 'Railway from another organization',
        grants: [{ ...grant(id(40)), provider: 'railway' }],
      },
    ];
    const { transport } = kingdomAt(reads);
    const read = await fetchKingdomReach('http://localhost:4100', 'test_user_token', transport);
    expect(providerFamilyOfIntegration(read, id(40))).toBe('railway');
    const owners = kingdomMap(read, new Set([id(16)]));
    expect(owners.at(-1)).toEqual({
      key: 'shared',
      name: 'Shared with you',
      owner: null,
      integrations: [
        {
          id: id(40),
          name: 'railway',
          provider: 'railway',
          enabled: true,
          held: [id(16)],
          resources: [],
        },
      ],
    });
    expect(kingdomMap(read, new Set()).map((owner) => owner.key)).not.toContain('shared');
  });
  test('maps owners to their not-deleted integrations, marking held Signets', async () => {
    const owners = kingdomMap(await reach(), new Set([id(11)]));
    expect(owners.map((owner) => owner.name)).toEqual(['Personal', 'Tribe']);
    const tribeGroup = owners[1];
    expect(tribeGroup?.owner).toEqual(orgOwner(tribe));
    expect(tribeGroup?.integrations.map((integration) => integration.id)).toEqual([
      id(1),
      id(3),
      id(5),
    ]);
    expect(tribeGroup?.integrations[0]).toEqual({
      id: id(1),
      name: 'Tribe Railway',
      provider: 'railway',
      enabled: true,
      held: [id(11)],
      resources: [{ id: id(21), name: 'api', kind: 'service' }],
    });
    const text = formatMap(owners);
    expect(text).toContain('Personal');
    expect(text).toContain('(no integrations)');
    expect(text).toContain(`railway  Tribe Railway  -i ${id(1)}  [held ${id(11)}]`);
  });
});
