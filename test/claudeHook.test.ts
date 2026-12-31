import { describe, expect, test } from 'bun:test';
import {
  buildClaudeHookCall,
  formatClaudeHookContext,
  mergeClaudeCodeHooks,
  runClaudeHook,
  selectChorusTarget,
} from '../src/claudeHook';
import { main } from '../src/cli';
import type { HeldReach } from '../src/run';

const id = (n: number) => `019a0000-0000-7000-8000-${String(n).padStart(12, '0')}`;

const makeReach = (
  entries: Array<{ integrationId: string; resourceId: string; ops: string[] }>,
): HeldReach[] =>
  entries.map((e, i) => ({
    integrationId: e.integrationId,
    provider: 'chorus',
    owner: null,
    name: `Chorus ${i}`,
    signetId: id(100 + i),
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

  test('UserPromptSubmit calls chorus.advise and formats spoken Warden chimes as additionalContext', async () => {
    const seenSpecs: unknown[] = [];
    const output = await runClaudeHook('UserPromptSubmit', {
      env: { KCP_HOOK_TIMEOUT_MS: '5000' },
      readStdin: async () => JSON.stringify({ prompt: 'How do I inspect soft-deleted rows?' }),
      resolveTarget: async () => ({
        credentialFile: '/tmp/signet.json',
        integrationId: id(1),
        resourceId: id(2),
      }),
      executeChorus: async (_target, spec) => {
        seenSpecs.push(spec);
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

    expect(seenSpecs).toEqual([
      {
        operation: 'chorus.advise',
        timeoutMs: 5000,
        input: { moment: 'How do I inspect soft-deleted rows?', deadlineMs: 5000 },
      },
    ]);
    expect(output).toEqual({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext:
          '[Chorus Wardens]\n- [audit-soft-delete]: Wrap reads in db.withDeleted(() => ...).',
      },
    });
  });

  test('PostToolUse ignores read-only tools and runs chorus.guard on Edit/Bash', async () => {
    expect(
      buildClaudeHookCall(
        'PostToolUse',
        { tool_name: 'Read', tool_input: { file_path: 'a.ts' } },
        {},
      ),
    ).toBeNull();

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

  test('SubagentStart formats chorus.brief and fails open on malformed JSON, timeout, or errors', async () => {
    const brief = formatClaudeHookContext('chorus.brief', {
      rosterRevision: 'rev1',
      elapsedMs: 10,
      contributions: [
        {
          callId: id(20),
          domain: 'permissions',
          outcome: 'spoke',
          snippets: ['Express checks in ReBAC syntax first.'],
          layers: ['l2'],
          confidence: 0.9,
        },
      ],
    });
    expect(brief).toBe('[Chorus Brief]\n- [permissions]: Express checks in ReBAC syntax first.');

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

  test('selectChorusTarget matches explicit resourceId or single unambiguous Chorus and fails open on ambiguity', () => {
    const one = makeReach([{ integrationId: id(1), resourceId: id(2), ops: ['chorus.advise'] }]);
    expect(selectChorusTarget(one, 'chorus.advise')?.resourceId).toBe(id(2));
    expect(selectChorusTarget(one, 'chorus.guard')).toBeNull();

    const two = makeReach([
      { integrationId: id(1), resourceId: id(2), ops: ['chorus.advise'] },
      { integrationId: id(3), resourceId: id(4), ops: ['chorus.advise'] },
    ]);
    expect(selectChorusTarget(two, 'chorus.advise')).toBeNull();
    expect(selectChorusTarget(two, 'chorus.advise', id(4))?.resourceId).toBe(id(4));
  });

  test('mergeClaudeCodeHooks preserves user hooks and is idempotent across re-runs', () => {
    const first = mergeClaudeCodeHooks({
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-check' }] }],
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo user' }] }],
    });
    const second = mergeClaudeCodeHooks(first);
    expect(second).toEqual(first);
    expect((second.UserPromptSubmit as unknown[]).length).toBe(2);
    expect((second.PreToolUse as unknown[]).length).toBe(1);
  });

  test('CLI main dispatches kcp hook claude cleanly and exits 0 under FOUNDRY_ACP_ACTIVE=1', async () => {
    const code = await main(
      ['hook', 'claude', 'UserPromptSubmit'],
      { FOUNDRY_ACP_ACTIVE: '1' },
      {
        readStdin: async () => JSON.stringify({ prompt: 'ignored' }),
        ask: async () => null,
        interactive: false,
      },
    );
    expect(code).toBe(0);
  });
});
