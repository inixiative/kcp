import {
  chorusAdviceResultSchema,
  chorusGuardResultSchema,
  chorusMomentLimit,
  chorusResourceKind,
} from '@inixiative/integrations/contracts';
import { SignetClient } from '@inixiative/signet';
import { defaultKingdomUrl, kcpHome, savedKingdomUrl } from './kingdom';
import { type HeldReach, heldReach } from './run';

export const CLAUDE_HOOK_EVENTS = ['UserPromptSubmit', 'PostToolUse', 'SubagentStart'] as const;
export type ClaudeHookEvent = (typeof CLAUDE_HOOK_EVENTS)[number];

const MUTATING_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash']);
const DEFAULT_ADVISE_TIMEOUT_MS = 12_000;
const DEFAULT_GUARD_TIMEOUT_MS = 6_000;

export const isClaudeHookEvent = (value: string | undefined): value is ClaudeHookEvent =>
  value !== undefined && (CLAUDE_HOOK_EVENTS as readonly string[]).includes(value);

const hookCommandFor = (event: ClaudeHookEvent): string => `kcp hook claude ${event}`;

type HookCommandEntry = {
  readonly type: 'command';
  readonly command: string;
  readonly timeout: number;
};

type HookMatcherEntry = {
  readonly matcher?: string;
  readonly hooks: readonly HookCommandEntry[];
};

const CLAUDE_HOOK_SPECS: Readonly<Record<ClaudeHookEvent, HookMatcherEntry>> = {
  UserPromptSubmit: {
    hooks: [{ type: 'command', command: hookCommandFor('UserPromptSubmit'), timeout: 15 }],
  },
  PostToolUse: {
    matcher: 'Edit|Write|MultiEdit|NotebookEdit|Bash',
    hooks: [{ type: 'command', command: hookCommandFor('PostToolUse'), timeout: 10 }],
  },
  SubagentStart: {
    hooks: [{ type: 'command', command: hookCommandFor('SubagentStart'), timeout: 10 }],
  },
};

const isManagedKcpHookBlock = (entry: unknown, command: string): boolean => {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const hooks = (entry as { hooks?: unknown }).hooks;
  if (!Array.isArray(hooks)) return false;
  return hooks.some(
    (item) =>
      typeof item === 'object' &&
      item !== null &&
      (item as { command?: unknown }).command === command,
  );
};

/**
 * Idempotently merges KCP's push-hook entries into Claude Code's `hooks` settings object,
 * preserving all user-defined hooks while deduplicating any existing `kcp hook claude <event>` block.
 */
export function mergeClaudeCodeHooks(existing: unknown): Record<string, unknown> {
  const base =
    existing && typeof existing === 'object' && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};
  for (const event of CLAUDE_HOOK_EVENTS) {
    const command = hookCommandFor(event);
    const currentList = Array.isArray(base[event]) ? base[event] : [];
    const preserved = currentList.filter((entry) => !isManagedKcpHookBlock(entry, command));
    base[event] = [...preserved, CLAUDE_HOOK_SPECS[event]];
  }
  return base;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const nonEmptyText = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;

const boundedTimeoutMs = (env: Record<string, string | undefined>, fallback: number): number => {
  const raw = env.KCP_HOOK_TIMEOUT_MS?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 1_000 && parsed <= 30_000 ? parsed : fallback;
};

type HookCallSpec = {
  readonly operation: 'chorus.advise' | 'chorus.guard' | 'chorus.brief';
  readonly input: Record<string, unknown>;
  readonly timeoutMs: number;
};

const summarizeToolInput = (
  tool: string,
  toolInput: unknown,
): { filePath?: string; summary: string } => {
  if (!isRecord(toolInput)) return { summary: tool };
  const filePath =
    nonEmptyText(toolInput.file_path) ??
    nonEmptyText(toolInput.filePath) ??
    nonEmptyText(toolInput.notebook_path) ??
    nonEmptyText(toolInput.path);
  const command = nonEmptyText(toolInput.command);
  if (command) {
    return {
      ...(filePath ? { filePath } : {}),
      summary: `${tool}: ${command}`.slice(0, 3_900),
    };
  }
  return {
    ...(filePath ? { filePath } : {}),
    summary: filePath ? `${tool} ${filePath}`.slice(0, 3_900) : tool,
  };
};

export function buildClaudeHookCall(
  event: ClaudeHookEvent,
  payload: unknown,
  env: Record<string, string | undefined>,
): HookCallSpec | null {
  if (!isRecord(payload)) return null;
  if (event === 'UserPromptSubmit') {
    const prompt = nonEmptyText(payload.prompt);
    if (!prompt) return null;
    const timeoutMs = boundedTimeoutMs(env, DEFAULT_ADVISE_TIMEOUT_MS);
    return {
      operation: 'chorus.advise',
      timeoutMs,
      input: { moment: prompt.slice(0, chorusMomentLimit), deadlineMs: timeoutMs },
    };
  }
  if (event === 'PostToolUse') {
    const tool = nonEmptyText(payload.tool_name);
    if (!tool || !MUTATING_TOOLS.has(tool)) return null;
    const { filePath, summary } = summarizeToolInput(tool, payload.tool_input);
    const timeoutMs = boundedTimeoutMs(env, DEFAULT_GUARD_TIMEOUT_MS);
    return {
      operation: 'chorus.guard',
      timeoutMs,
      input: {
        observations: [{ callIndex: 0, tool, ...(filePath ? { filePath } : {}), summary }],
        deadlineMs: timeoutMs,
      },
    };
  }
  const brief =
    nonEmptyText(payload.prompt) ??
    nonEmptyText(payload.description) ??
    nonEmptyText(payload.agent_type);
  if (!brief) return null;
  const timeoutMs = boundedTimeoutMs(env, DEFAULT_GUARD_TIMEOUT_MS);
  return {
    operation: 'chorus.brief',
    timeoutMs,
    input: { moment: brief.slice(0, chorusMomentLimit), deadlineMs: timeoutMs },
  };
}

export function formatClaudeHookContext(
  operation: HookCallSpec['operation'],
  result: unknown,
): string | null {
  if (operation === 'chorus.guard') {
    const parsed = chorusGuardResultSchema.safeParse(result);
    if (!parsed.success || !parsed.data.findings.length) return null;
    const lines = parsed.data.findings.map(
      (f) => `- [${f.domain}]${f.location ? ` (${f.location})` : ''}: ${f.description}`,
    );
    return `[Chorus Guard]\n${lines.join('\n')}`;
  }
  const parsed = chorusAdviceResultSchema.safeParse(result);
  if (!parsed.success) return null;
  const spoken = parsed.data.contributions.filter(
    (entry) => entry.outcome === 'spoke' && entry.snippets.length > 0,
  );
  if (!spoken.length) return null;
  const header = operation === 'chorus.brief' ? '[Chorus Brief]' : '[Chorus Wardens]';
  const lines = spoken.map((entry) => `- [${entry.domain}]: ${entry.snippets.join(' ')}`);
  return `${header}\n${lines.join('\n')}`;
}

export type ResolvedChorusTarget = {
  readonly credentialFile: string;
  readonly integrationId: string;
  readonly resourceId: string;
};

export function selectChorusTarget(
  reach: readonly HeldReach[],
  operation: HookCallSpec['operation'],
  preferredResourceId?: string,
): ResolvedChorusTarget | null {
  const candidates: ResolvedChorusTarget[] = [];
  for (const entry of reach) {
    for (const resource of entry.resources) {
      if (resource.kind !== chorusResourceKind || !resource.operations.includes(operation))
        continue;
      candidates.push({
        credentialFile: entry.credentialFile,
        integrationId: entry.integrationId,
        resourceId: resource.id,
      });
    }
  }
  if (!candidates.length) return null;
  if (preferredResourceId) {
    return candidates.find((candidate) => candidate.resourceId === preferredResourceId) ?? null;
  }
  return candidates.length === 1 ? (candidates[0] ?? null) : null;
}

export type ClaudeHookOutput = {
  readonly hookSpecificOutput: {
    readonly hookEventName: ClaudeHookEvent;
    readonly additionalContext: string;
  };
};

export type ClaudeHookDeps = {
  readonly env?: Record<string, string | undefined>;
  readonly readStdin?: () => Promise<string>;
  readonly resolveTarget?: (
    operation: HookCallSpec['operation'],
    env: Record<string, string | undefined>,
  ) => Promise<ResolvedChorusTarget | null>;
  readonly executeChorus?: (target: ResolvedChorusTarget, spec: HookCallSpec) => Promise<unknown>;
};

const withTimeout = async <T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

const defaultResolveTarget = async (
  operation: HookCallSpec['operation'],
  env: Record<string, string | undefined>,
): Promise<ResolvedChorusTarget | null> => {
  const home = kcpHome(env);
  const url = defaultKingdomUrl(undefined, await savedKingdomUrl(home), env);
  const { reach } = await heldReach(home, url);
  return selectChorusTarget(reach, operation, env.KINGDOM_CHORUS_RESOURCE_ID?.trim() || undefined);
};

const defaultExecuteChorus = async (
  target: ResolvedChorusTarget,
  spec: HookCallSpec,
): Promise<unknown> => {
  const client = await SignetClient.fromFile(target.credentialFile);
  const response = await client.execute({
    integrationId: target.integrationId,
    operation: spec.operation,
    input: { resourceId: target.resourceId, ...spec.input },
  });
  return response.result;
};

/**
 * Runs one Claude Code push hook (`UserPromptSubmit`, `PostToolUse`, `SubagentStart`).
 * Always self-opts-out in <1ms when Foundry ACP is active (`FOUNDRY_ACP_ACTIVE=1`), and always
 * fails open on missing Signet, timeout, or transport errors so Claude Code is never blocked.
 */
export async function runClaudeHook(
  event: ClaudeHookEvent,
  deps: ClaudeHookDeps = {},
): Promise<ClaudeHookOutput | null> {
  const env = deps.env ?? process.env;
  if (env.FOUNDRY_ACP_ACTIVE === '1' || env.FOUNDRY_HOOK_BYPASS === '1') return null;

  try {
    const rawStdin = deps.readStdin ? await deps.readStdin() : '';
    if (!rawStdin.trim()) return null;
    const payload: unknown = JSON.parse(rawStdin);
    const spec = buildClaudeHookCall(event, payload, env);
    if (!spec) return null;

    const resolveTarget = deps.resolveTarget ?? defaultResolveTarget;
    const executeChorus = deps.executeChorus ?? defaultExecuteChorus;
    const target = await withTimeout(resolveTarget(spec.operation, env), spec.timeoutMs);
    if (!target) return null;

    const result = await withTimeout(executeChorus(target, spec), spec.timeoutMs);
    if (!result) return null;

    const additionalContext = formatClaudeHookContext(spec.operation, result);
    if (!additionalContext) return null;
    return {
      hookSpecificOutput: {
        hookEventName: event,
        additionalContext,
      },
    };
  } catch (error) {
    if (env.KCP_HOOK_DEBUG === '1') {
      console.error(
        `kcp hook claude ${event} skipped:`,
        error instanceof Error ? error.message : String(error),
      );
    }
    return null;
  }
}
