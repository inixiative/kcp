import { describe, expect, test } from 'bun:test';
import {
  buildClaudeHookCall,
  mergeClaudeCodeHooks,
  runClaudeHook,
  selectChorusTarget,
} from '../src/claudeHook';
import { main } from '../src/cli';
import type { HeldReach } from '../src/run';

const id = (n: number) => `019a0000-0000-7000-8000-${String(n).padStart(12, '0')}`;

const makeReach = (
  entries: Array<{ integrationId: string; resourceId: string; ops: string[]; signetId?: string }>,
): HeldReach[] =>
  entries.map((e, i) => ({
    integrationId: e.integrationId,
    provider: 'chorus',
    owner: null,
    name: `Chorus ${i}`,
    signetId: e.signetId ?? id(100 + i),
    credentialFile: `/tmp/signet-${i}.json`,
    resources: [
      {
        id: e.resourceId,
        name: `Project ${i}`,
        kind: 'chorus',
        operations: e.ops,
      },
    ],
  }));

describe('Claude Code push hooks (kcp hook claude)', () => {
  test('self-opts-out immediately when FOUNDRY_ACP_ACTIVE=1 without reading stdin or calling Kingdom', async () => {
    let readCalled = false;
    let resolveCalled = false;
    let execCalled = false;
    const result = await runClaudeHook('UserPromptSubmit', {
      env: { FOUNDRY_ACP_ACTIVE: '1' },
      readStdin: async () => {
        readCalled = true;
        return JSON.stringify({ prompt: 'should never be read' });
      },
      resolveTarget: async () => {
        resolveCalled = true;
        return null;
      },
      executeChorus: async () => {
        execCalled = true;
        return null;
      },
    });
    expect(result).toBeNull();
    expect(readCalled).toBe(false);
    expect(resolveCalled).toBe(false);
    expect(execCalled).toBe(false);
  });

  test('UserPromptSubmit calls chorus.advise with remaining budget and formats spoken Warden chimes', async () => {
    const seen: Array<{ spec: unknown; remainingMs: number; preferred?: string }> = [];
    const output = await runClaudeHook('UserPromptSubmit', {
      env: {},
      resourceId: id(2),
      budgetMs: 4_000,
      readStdin: async () => JSON.stringify({ prompt: 'How do I inspect soft-deleted rows?' }),
      resolveTarget: async (_op, _env, _rem, preferred) => ({
        credentialFile: '/tmp/signet.json',
        integrationId: id(1),
        resourceId: preferred ?? id(9),
      }),
      executeChorus: async (target, spec, remainingMs) => {
        seen.push({ spec, remainingMs, preferred: target.resourceId });
        return {
          rosterRevision: 'rev1',
          elapsedMs: 120,
          contributions: [
            {
              callId: id(10),
              domain: 'audit-soft-delete',
              outcome: 'spoke',
              snippets: ['Wrap reads in db.withDeleted(() => ...).'],
              layers: ['l2'],
              confidence: 0.95,
            },
            {
              callId: id(11),
              domain: 'unrelated',
              outcome: 'no-comment',
              snippets: [],
              layers: ['l1'],
              confidence: 0.1,
            },
          ],
        };
      },
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.preferred).toBe(id(2));
    expect(seen[0]?.remainingMs).toBeGreaterThan(0);
    expect(seen[0]?.remainingMs).toBeLessThanOrEqual(4_000);
    expect(seen[0]?.spec).toEqual({
      operation: 'chorus.advise',
      budgetMs: 12_000,
      input: { moment: 'How do I inspect soft-deleted rows?' },
    });
    expect(output).toEqual({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext:
          '[Chorus Wardens]\n- [audit-soft-delete]: Wrap reads in db.withDeleted(() => ...).',
      },
    });
  });

  test('PostToolUse ignores read-only tools, sends edit detail and capped filePath to chorus.guard', async () => {
    expect(
      buildClaudeHookCall('PostToolUse', { tool_name: 'Read', tool_input: { file_path: 'a.ts' } }),
    ).toBeNull();

    const longPath = `${'a'.repeat(1_200)}.ts`;
    const built = buildClaudeHookCall('PostToolUse', {
      tool_name: 'Edit',
      tool_input: {
        file_path: longPath,
        old_string: 'const x = db;',
        new_string: 'const x = scopedDb;',
      },
    });
    const observation = (
      built?.input.observations as Array<{ filePath?: string; detail?: string; summary: string }>
    )[0];
    expect(observation?.filePath?.length).toBe(1_024);
    expect(observation?.detail).toContain('--- before\nconst x = db;');
    expect(observation?.detail).toContain('+++ after\nconst x = scopedDb;');

    const output = await runClaudeHook('PostToolUse', {
      env: {},
      readStdin: async () =>
        JSON.stringify({
          tool_name: 'Edit',
          tool_input: { file_path: 'src/users.ts', old_string: 'a', new_string: 'b' },
        }),
      resolveTarget: async () => ({
        credentialFile: '/tmp/signet.json',
        integrationId: id(1),
        resourceId: id(2),
      }),
      executeChorus: async () => ({
        rosterRevision: 'rev1',
        findings: [
          {
            domain: 'db-scoped-client',
            severity: 'advisory',
            description: 'Never pass db as a function parameter.',
            location: 'src/users.ts:42',
          },
        ],
        checkedDomains: ['db-scoped-client'],
        skippedDomains: [],
        elapsedMs: 40,
      }),
    });

    expect(output).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        additionalContext:
          '[Chorus Guard]\n- [db-scoped-client] (src/users.ts:42): Never pass db as a function parameter.',
      },
    });
  });

  test('fails open within one shared deadline across stdin, resolve, and execute, and on errors', async () => {
    const start = Date.now();
    const timedOut = await runClaudeHook('UserPromptSubmit', {
      env: {},
      budgetMs: 80,
      readStdin: async () => JSON.stringify({ prompt: 'slow' }),
      resolveTarget: async () => {
        await new Promise((r) => setTimeout(r, 50));
        return { credentialFile: '/tmp/s.json', integrationId: id(1), resourceId: id(2) };
      },
      executeChorus: async (_t, _s, remainingMs) => {
        // Execute only gets what resolve left of the single 80ms budget.
        expect(remainingMs).toBeLessThanOrEqual(45);
        await new Promise((r) => setTimeout(r, 200));
        return { rosterRevision: 'r', elapsedMs: 1, contributions: [] };
      },
    });
    expect(timedOut).toBeNull();
    expect(Date.now() - start).toBeLessThan(200);

    // Unclosed stdin also respects the shared budget.
    const stdinTimedOut = await runClaudeHook('UserPromptSubmit', {
      env: {},
      budgetMs: 50,
      readStdin: () => new Promise<string>(() => {}),
    });
    expect(stdinTimedOut).toBeNull();

    expect(
      await runClaudeHook('UserPromptSubmit', {
        env: {},
        readStdin: async () => '{bad json',
      }),
    ).toBeNull();

    expect(
      await runClaudeHook('UserPromptSubmit', {
        env: {},
        readStdin: async () => JSON.stringify({ prompt: 'test' }),
        resolveTarget: async () => ({
          credentialFile: '/tmp/s.json',
          integrationId: id(1),
          resourceId: id(2),
        }),
        executeChorus: async () => {
          throw Error('network down');
        },
      }),
    ).toBeNull();
  });

  test('selectChorusTarget dedupes multiple Signets on one Chorus resource and fails open on multi-Chorus ambiguity', () => {
    const duplicateSignets = makeReach([
      { integrationId: id(1), resourceId: id(2), ops: ['chorus.advise'], signetId: id(202) },
      { integrationId: id(1), resourceId: id(2), ops: ['chorus.advise'], signetId: id(201) },
    ]);
    // Two held Signets granting the same resource resolve deterministically to the first sorted Signet.
    expect(selectChorusTarget(duplicateSignets, 'chorus.advise')).toEqual({
      credentialFile: '/tmp/signet-1.json',
      integrationId: id(1),
      resourceId: id(2),
    });
    expect(selectChorusTarget(duplicateSignets, 'chorus.guard')).toBeNull();

    const twoResources = makeReach([
      { integrationId: id(1), resourceId: id(2), ops: ['chorus.advise'] },
      { integrationId: id(3), resourceId: id(4), ops: ['chorus.advise'] },
    ]);
    expect(selectChorusTarget(twoResources, 'chorus.advise')).toBeNull();
    expect(selectChorusTarget(twoResources, 'chorus.advise', id(4))?.resourceId).toBe(id(4));
  });

  test('mergeClaudeCodeHooks preserves co-located user hooks, cleans legacy blocks, and refuses malformed hooks', () => {
    const resourceId = id(55);
    const first = mergeClaudeCodeHooks(
      {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-check' }] }],
        UserPromptSubmit: [
          {
            hooks: [
              { type: 'command', command: 'echo user' },
              { type: 'command', command: 'kcp hook claude UserPromptSubmit', timeout: 15 },
            ],
          },
        ],
        SubagentStart: [
          { hooks: [{ type: 'command', command: 'kcp hook claude SubagentStart', timeout: 10 }] },
        ],
      },
      resourceId,
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.hooks.SubagentStart).toBeUndefined();
    expect(first.hooks.UserPromptSubmit).toEqual([
      { hooks: [{ type: 'command', command: 'echo user' }] },
      {
        hooks: [
          {
            type: 'command',
            command: `kcp hook claude UserPromptSubmit --on ${resourceId}`,
            timeout: 15,
          },
        ],
      },
    ]);
    const second = mergeClaudeCodeHooks(first.hooks, resourceId);
    expect(second).toEqual(first);

    expect(mergeClaudeCodeHooks('not-an-object').ok).toBe(false);
    expect(mergeClaudeCodeHooks({ UserPromptSubmit: 'not-an-array' }).ok).toBe(false);
  });

  test('CLI main dispatches kcp hook claude cleanly and ignores unknown events', async () => {
    const code = await main(
      ['hook', 'claude', 'UserPromptSubmit', '--on', id(2)],
      { FOUNDRY_ACP_ACTIVE: '1' },
      {
        readStdin: async () => JSON.stringify({ prompt: 'ignored' }),
        ask: async () => null,
        interactive: false,
      },
    );
    expect(code).toBe(0);

    expect(
      await main(
        ['hook', 'claude', 'SubagentStart'],
        {},
        { readStdin: async () => '{}', ask: async () => null, interactive: false },
      ),
    ).toBe(0);
  });
});
