import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SignetHolders, SignetHttpError } from '@inixiative/signet';
import { grantedOperations } from '../src/call';
import { executionError, heldReach, runCommand } from '../src/run';
import { integrationNamed } from '../src/selectors';
import { holdSignet, id, orgOwner, tribe } from './fixtures';

const url = 'http://127.0.0.1:1';
const homes: string[] = [];
afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

const template = { id: id(21), name: 'inixiative/template', kind: 'repository' };
const kingdom = { id: id(22), name: 'inixiative/kingdom', kind: 'repository' };
const team = { id: id(23), name: 'Web', kind: 'team' };
const on = (integrationId: string, provider: string, ...resources: (typeof template)[]) =>
  resources.map((resource) => ({ ...resource, integrationId, provider }));

/** One Signet over two integrations: GitHub (two repositories) and Linear (a team). */
const holders = (unread?: string) =>
  new SignetHolders({
    describe: async ({ signetId }) => {
      if (signetId === unread) throw new SignetHttpError(502);
      return {
        signetId,
        name: 'Agent access',
        expiresAt: null,
        lifecycle: 'ongoing',
        taskId: null,
        currentRevision: 1,
        remainingRequests: null,
        holder: null,
        operations: [
          {
            key: 'pulls.read',
            name: 'Read a pull request',
            resources: on(id(1), 'github', template, kingdom),
          },
          { key: 'commits.read', name: 'Read commits', resources: on(id(1), 'github', template) },
          { key: 'issues.read', name: 'Read issues', resources: on(id(2), 'linear', team) },
          { key: 'events.Issue.create', name: 'New issues', resources: on(id(2), 'linear', team) },
        ],
      };
    },
  });

async function machine(unread?: string) {
  const home = await mkdtemp(join(tmpdir(), 'kcp-call-'));
  homes.push(home);
  await holdSignet(home, url, { signetId: id(11), owner: orgOwner(tribe) });
  if (unread) await holdSignet(home, url, { signetId: unread, owner: orgOwner(tribe) });
  const sent: unknown[] = [];
  const kcp = (...argv: string[]) =>
    runCommand({
      argv,
      home,
      url,
      cwd: home,
      holders: holders(unread),
      execute: async (_file, request) => {
        sent.push(request);
        return { executionId: id(70), result: 'ok' };
      },
    });
  return { home, kcp, sent };
}

describe('kcp call', () => {
  test('the same call reaches two different integrations', async () => {
    const { kcp, sent } = await machine();
    await kcp(
      'call',
      'github',
      'pulls.read',
      '--on',
      'inixiative/kingdom',
      '--input',
      '{"pullNumber":12}',
    );
    await kcp('call', 'linear', 'issues.read', '--input', '{"issueId":"WEB-1"}');
    expect(sent).toEqual([
      {
        integrationId: id(1),
        operation: 'pulls.read',
        input: { resourceId: id(22), pullNumber: 12, limit: 20 },
      },
      {
        integrationId: id(2),
        operation: 'issues.read',
        input: { resourceId: id(23), issueId: 'WEB-1', limit: 20 },
      },
    ]);
  });

  test('the one resource an operation is granted on need not be named', async () => {
    const { kcp, sent } = await machine();
    await kcp('call', 'github', 'commits.read');
    expect(sent).toMatchObject([{ input: { resourceId: id(21) } }]);
  });

  test('--input never moves the call to another resource', async () => {
    const { kcp, sent } = await machine();
    await kcp('call', 'github', 'commits.read', '--input', `{"resourceId":"${id(22)}"}`);
    expect(sent).toMatchObject([{ input: { resourceId: id(21) } }]);
  });

  test.each([
    [['github'], /name an operation/],
    [['github', 'pulls.create'], /no Signet held here grants pulls\.create/],
    [
      ['github', 'pulls.read'],
      new RegExp(`Choose one:[\\s\\S]*--on ${id(21)}[\\s\\S]*--on ${id(22)}`),
    ],
    [['github', 'pulls.read', '--on', 'other/repo'], /not granted on "other\/repo"/],
    [['github', 'commits.read', '--on', ''], /not granted on ""/],
    [['github', 'commits.read', '12'], /12 is left over/],
    [['github', 'commits.read', '--input', 'pull 12'], /takes a JSON object/],
    [['github', 'commits.read', '--input', '[12]'], /takes a JSON object/],
    [['github', 'commits.read', '--input', '{"limit":100}'], /<=50/],
  ])('%p says what to do instead, and sends nothing', async (argv, message) => {
    const { kcp, sent } = await machine();
    await expect(kcp('call', ...argv)).rejects.toThrow(message);
    expect(sent).toEqual([]);
  });
});

describe('a Signet Kingdom gave no answer for', () => {
  test('it may be the one that was meant, so nothing is sent', async () => {
    const { kcp, sent } = await machine(id(12));
    await expect(kcp('call', 'github', 'commits.read')).rejects.toThrow(
      /Nothing was sent.*000000000012 may do/,
    );
    expect(sent).toEqual([]);
  });

  test('an integration chosen exactly is still called', async () => {
    const { kcp, sent } = await machine(id(12));
    await kcp('-i', id(1), 'call', 'github', 'commits.read');
    expect(sent).toHaveLength(1);
  });
});

describe('kcp operations', () => {
  test('lists each call once, where it may go and what it takes, and leaves out events', async () => {
    const { home } = await machine();
    const { reach } = await heldReach(home, url, holders());
    const all = grantedOperations(reach);
    expect(
      all.map(({ integration, operation, on }) => [
        integration,
        operation,
        on.map(({ name }) => name),
      ]),
    ).toEqual([
      ['github', 'pulls.read', ['inixiative/template', 'inixiative/kingdom']],
      ['github', 'commits.read', ['inixiative/template']],
      ['linear', 'issues.read', ['Web']],
    ]);
    expect(all[0]?.input).toMatchObject({
      properties: { pullNumber: { type: 'integer' }, limit: { default: 20, maximum: 50 } },
      required: ['pullNumber'],
    });
    expect(grantedOperations(reach, 'linear')).toHaveLength(1);
  });
});

test('a Signet that expired here blocks nothing, and the person hears how to enroll it again', async () => {
  const { home, sent } = await machine();
  const past = new Date(Date.now() - 1000).toISOString();
  await holdSignet(home, url, { signetId: id(12), owner: orgOwner(tribe), idleExpiresAt: past });
  const heard: string[] = [];
  await runCommand({
    argv: ['call', 'github', 'commits.read'],
    home,
    url,
    cwd: home,
    holders: holders(id(12)),
    onNotice: (message) => heard.push(message),
    execute: async (_file, request) => sent.push(request),
  });
  expect(sent).toHaveLength(1);
  expect(heard.join()).toMatch(/000000000012 expired.*kcp login --signet/);
});

test('a name that could mean either of two integrations is refused', () => {
  expect(integrationNamed('gmail')).toBe('google');
  expect(integrationNamed('github')).toBe('github');
  for (const name of ['githubUser', 'githubOrganization'])
    expect(() => integrationNamed(name)).toThrow(/Say github, and choose with -i/);
});

test('a resource or an input given twice is refused, never the last one taken', async () => {
  const { kcp, sent } = await machine();
  const twice = kcp('call', 'github', 'pulls.read', '--on', id(21), '--on', id(22));
  await expect(twice).rejects.toThrow(/once each/);
  expect(sent).toEqual([]);
});

test('a call that failed after it was sent says so, unless Kingdom refused it', () => {
  const refused = new SignetHttpError(403, 'Not granted');
  expect(executionError(refused, 'pulls.create')).toBe(refused);
  for (const error of [
    new TypeError('socket closed'),
    new SyntaxError('<'),
    new SignetHttpError(502),
  ])
    expect(executionError(error, 'pulls.create').message).toMatch(/may still have happened/);
});
