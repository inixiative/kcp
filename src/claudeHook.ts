import {
  chorusAdviceResultSchema,
  chorusGuardResultSchema,
  chorusMomentLimit,
  chorusResourceKind,
} from '@inixiative/integrations/contracts';
import { SignetClient } from '@inixiative/signet';
import { accessInputSchema } from '@inixiative/signet/contracts';
import { defaultKingdomUrl, kcpHome, savedKingdomUrl } from './kingdom';
import { type HeldReach, heldReach } from './run';

export const CLAUDE_HOOK_EVENTS = ['UserPromptSubmit', 'PostToolUse'] as const;
export type ClaudeHookEvent = (typeof CLAUDE_HOOK_EVENTS)[number];

const MUTATING_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash'] as const;
const MUTATING_TOOL_SET = new Set<string>(MUTATING_TOOLS);
const ADVISE_BUDGET_MS = 12_000;
const GUARD_BUDGET_MS = 7_000;
const MIN_STAGE_TIMEOUT_MS = 500;
const MIN_CHORUS_DEADLINE_MS = 1_000;
const MAX_FILE_PATH_CHARS = 1_024;
const MAX_SUMMARY_CHARS = 3_900;
const MAX_DETAIL_CHARS = 16_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MANAGED_KCP_HOOK_RE = /\bhook claude (?:UserPromptSubmit|PostToolUse|SubagentStart)\b/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const nonEmptyText = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;

export const isClaudeHookEvent = (value: string | undefined): value is ClaudeHookEvent =>
  value !== undefined && (CLAUDE_HOOK_EVENTS as readonly string[]).includes(value);

const hookCommandFor = (event: ClaudeHookEvent, chorusResourceId?: string): string => {
  const safeResourceId =
    chorusResourceId && UUID_RE.test(chorusResourceId) ? chorusResourceId : undefined;
  return safeResourceId
    ? `kcp hook claude ${event} --on ${safeResourceId}`
    : `kcp hook claude ${event}`;
};

type HookCommandEntry = {
  readonly type: 'command';
  readonly command: string;
  readonly timeout: number;
};

type HookMatcherEntry = {
  readonly matcher?: string;
  readonly hooks: readonly HookCommandEntry[];
};

const claudeHookSpecFor = (event: ClaudeHookEvent, chorusResourceId?: string): HookMatcherEntry =>
  event === 'PostToolUse'
    ? {
        matcher: MUTATING_TOOLS.join('|'),
        hooks: [
          {
            type: 'command',
            command: hookCommandFor('PostToolUse', chorusResourceId),
            timeout: 10,
          },
        ],
      }
    : {
        hooks: [
          {
            type: 'command',
            command: hookCommandFor('UserPromptSubmit', chorusResourceId),
            timeout: 15,
          },
        ],
      };

const isManagedKcpHookItem = (item: unknown): boolean =>
  isRecord(item) && typeof item.command === 'string' && MANAGED_KCP_HOOK_RE.test(item.command);

const stripManagedHookItems = (entries: readonly unknown[]): unknown[] => {
  const preserved: unknown[] = [];
  for (const entry of entries) {
    if (!isRecord(entry) || !Array.isArray(entry.hooks)) {
      preserved.push(entry);
      continue;
    }
    const remaining = entry.hooks.filter((item) => !isManagedKcpHookItem(item));
    if (remaining.length === entry.hooks.length) {
      preserved.push(entry);
    } else if (remaining.length > 0) {
      preserved.push({ ...entry, hooks: remaining });
    }
  }
  return preserved;
};

export type MergeClaudeHooksResult =
  | { readonly ok: true; readonly hooks: Record<string, unknown> }
  | { readonly ok: false; readonly message: string };

/**
 * Merges KCP push-hook blocks into a Claude Code `hooks` object while preserving user hooks
 * (including hooks co-located in the same matcher block) and refusing malformed hook config.
 */
export function mergeClaudeCodeHooks(
  existing: unknown,
  chorusResourceId?: string,
): MergeClaudeHooksResult {
  if (existing !== undefined && !isRecord(existing)) {
    return { ok: false, message: 'Existing Claude Code `hooks` field must be a JSON object.' };
  }
  const base: Record<string, unknown> = existing ? { ...existing } : {};

  // Clean up any legacy KCP SubagentStart hook block if a prior version installed one.
  if (base.SubagentStart !== undefined) {
    if (!Array.isArray(base.SubagentStart)) {
      return {
        ok: false,
        message: 'Existing Claude Code `hooks.SubagentStart` field must be a JSON array.',
      };
    }
    const cleaned = stripManagedHookItems(base.SubagentStart);
    if (cleaned.length > 0) {
      base.SubagentStart = cleaned;
    } else {
      delete base.SubagentStart;
    }
  }

  for (const event of CLAUDE_HOOK_EVENTS) {
    const current = base[event];
    if (current !== undefined && !Array.isArray(current)) {
      return {
        ok: false,
        message: `Existing Claude Code \`hooks.${event}\` field must be a JSON array.`,
      };
    }
    const preserved = current ? stripManagedHookItems(current) : [];
    base[event] = [...preserved, claudeHookSpecFor(event, chorusResourceId)];
  }
  return { ok: true, hooks: base };
}

export type HookCallSpec = {
  readonly operation: 'chorus.advise' | 'chorus.guard';
  readonly input: Record<string, unknown>;
  readonly budgetMs: number;
};

const extractToolDetail = (toolInput: Record<string, unknown>): string | undefined => {
  const parts: string[] = [];
  const command = nonEmptyText(toolInput.command);
  if (command) parts.push(command);
  const oldStr = nonEmptyText(toolInput.old_string);
  const newStr = nonEmptyText(toolInput.new_string);
  if (oldStr || newStr) {
    if (oldStr) parts.push(`--- before\n${oldStr}`);
    if (newStr) parts.push(`+++ after\n${newStr}`);
  }
  const content = nonEmptyText(toolInput.content) ?? nonEmptyText(toolInput.new_source);
  if (content) parts.push(content);
  if (Array.isArray(toolInput.edits)) {
    for (const edit of toolInput.edits) {
      if (!isRecord(edit)) continue;
      const before = nonEmptyText(edit.old_string);
      const after = nonEmptyText(edit.new_string);
      if (before) parts.push(`--- before\n${before}`);
      if (after) parts.push(`+++ after\n${after}`);
    }
  }
  if (!parts.length) return undefined;
  return parts.join('\n').slice(0, MAX_DETAIL_CHARS);
};

const summarizeToolInput = (
  tool: string,
  toolInput: unknown,
): { filePath?: string; summary: string; detail?: string } => {
  if (!isRecord(toolInput)) return { summary: tool };
  const rawFilePath =
    nonEmptyText(toolInput.file_path) ??
    nonEmptyText(toolInput.filePath) ??
    nonEmptyText(toolInput.notebook_path) ??
    nonEmptyText(toolInput.path);
  const filePath = rawFilePath?.slice(0, MAX_FILE_PATH_CHARS);
  const command = nonEmptyText(toolInput.command);
  const detail = extractToolDetail(toolInput);
  const summary = command
    ? `${tool}: ${command}`.slice(0, MAX_SUMMARY_CHARS)
    : filePath
      ? `${tool} ${filePath}`.slice(0, MAX_SUMMARY_CHARS)
      : tool;
  return {
    ...(filePath ? { filePath } : {}),
    summary,
    ...(detail ? { detail } : {}),
  };
};

export function buildClaudeHookCall(event: ClaudeHookEvent, payload: unknown): HookCallSpec | null {
  if (!isRecord(payload)) return null;
  if (event === 'UserPromptSubmit') {
    const prompt = nonEmptyText(payload.prompt);
    if (!prompt) return null;
    return {
      operation: 'chorus.advise',
      budgetMs: ADVISE_BUDGET_MS,
      input: { moment: prompt.slice(0, chorusMomentLimit) },
    };
  }
  const tool = nonEmptyText(payload.tool_name);
  if (!tool || !MUTATING_TOOL_SET.has(tool)) return null;
  const { filePath, summary, detail } = summarizeToolInput(tool, payload.tool_input);
  return {
    operation: 'chorus.guard',
    budgetMs: GUARD_BUDGET_MS,
    input: {
      observations: [
        {
          callIndex: 0,
          tool,
          ...(filePath ? { filePath } : {}),
          summary,
          ...(detail ? { detail } : {}),
        },
      ],
    },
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
  const lines = spoken.map((entry) => `- [${entry.domain}]: ${entry.snippets.join(' ')}`);
  return `[Chorus Wardens]\n${lines.join('\n')}`;
}

export type ResolvedChorusTarget = {
  readonly credentialFile: string;
  readonly integrationId: string;
  readonly resourceId: string;
};

/**
 * Selects the Chorus resource to call, deduplicating multiple Signets that grant the same
 * resource so holding more than one Signet on one Chorus never looks ambiguous.
 */
export function selectChorusTarget(
  reach: readonly HeldReach[],
  operation: HookCallSpec['operation'],
  preferredResourceId?: string,
): ResolvedChorusTarget | null {
  const byResourceId = new Map<string, ResolvedChorusTarget>();
  const sortedReach = [...reach].sort((a, b) => a.signetId.localeCompare(b.signetId));
  for (const entry of sortedReach) {
    for (const resource of entry.resources) {
      if (resource.kind !== chorusResourceKind || !resource.operations.includes(operation))
        continue;
      if (!byResourceId.has(resource.id)) {
        byResourceId.set(resource.id, {
          credentialFile: entry.credentialFile,
          integrationId: entry.integrationId,
          resourceId: resource.id,
        });
      }
    }
  }
  if (!byResourceId.size) return null;
  if (preferredResourceId) {
    return byResourceId.get(preferredResourceId) ?? null;
  }
  return byResourceId.size === 1 ? ([...byResourceId.values()][0] ?? null) : null;
}

export type ClaudeHookOutput = {
  readonly hookSpecificOutput: {
    readonly hookEventName: ClaudeHookEvent;
    readonly additionalContext: string;
  };
};

export type ClaudeHookDeps = {
  readonly env?: Record<string, string | undefined>;
  readonly resourceId?: string;
  readonly budgetMs?: number;
  readonly readStdin?: () => Promise<string>;
  readonly resolveTarget?: (
    operation: HookCallSpec['operation'],
    env: Record<string, string | undefined>,
    remainingMs: number,
    preferredResourceId?: string,
  ) => Promise<ResolvedChorusTarget | null>;
  readonly executeChorus?: (
    target: ResolvedChorusTarget,
    spec: HookCallSpec,
    remainingMs: number,
  ) => Promise<unknown>;
};

const withTimeout = async <T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> => {
  if (timeoutMs <= 0) return null;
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
  remainingMs: number,
  preferredResourceId?: string,
): Promise<ResolvedChorusTarget | null> => {
  const home = kcpHome(env);
  const url = defaultKingdomUrl(undefined, await savedKingdomUrl(home), env);
  const { reach } = await heldReach(
    home,
    url,
    undefined,
    Math.max(MIN_STAGE_TIMEOUT_MS, remainingMs),
  );
  return selectChorusTarget(
    reach,
    operation,
    preferredResourceId ?? (env.KINGDOM_CHORUS_RESOURCE_ID?.trim() || undefined),
  );
};

const defaultExecuteChorus = async (
  target: ResolvedChorusTarget,
  spec: HookCallSpec,
  remainingMs: number,
): Promise<unknown> => {
  const parsedInput = accessInputSchema.safeParse({
    ...spec.input,
    resourceId: target.resourceId,
    deadlineMs: Math.max(MIN_CHORUS_DEADLINE_MS, remainingMs),
  });
  if (!parsedInput.success) return null;
  const client = await SignetClient.fromFile(target.credentialFile);
  const response = await client.execute(
    {
      integrationId: target.integrationId,
      operation: spec.operation,
      input: parsedInput.data,
    },
    { timeoutMs: Math.max(MIN_STAGE_TIMEOUT_MS, remainingMs) },
  );
  return response.result;
};

/**
 * Runs one Claude Code push hook (`UserPromptSubmit` or `PostToolUse`) under a single shared
 * wall-clock budget, opting out immediately under Foundry ACP (`FOUNDRY_ACP_ACTIVE=1`) and
 * failing open on any missing Signet, timeout, or transport error.
 */
export async function runClaudeHook(
  event: ClaudeHookEvent,
  deps: ClaudeHookDeps = {},
): Promise<ClaudeHookOutput | null> {
  const env = deps.env ?? process.env;
  if (env.FOUNDRY_ACP_ACTIVE === '1') return null;

  const totalBudgetMs =
    deps.budgetMs ?? (event === 'UserPromptSubmit' ? ADVISE_BUDGET_MS : GUARD_BUDGET_MS);
  const deadlineAt = Date.now() + totalBudgetMs;
  const remaining = () => deadlineAt - Date.now();

  try {
    const rawStdin = deps.readStdin ? await withTimeout(deps.readStdin(), remaining()) : '';
    if (!rawStdin?.trim()) return null;
    const payload: unknown = JSON.parse(rawStdin);
    const spec = buildClaudeHookCall(event, payload);
    if (!spec) return null;

    const preferredResourceId =
      deps.resourceId?.trim() || env.KINGDOM_CHORUS_RESOURCE_ID?.trim() || undefined;
    const resolveTarget = deps.resolveTarget ?? defaultResolveTarget;
    const executeChorus = deps.executeChorus ?? defaultExecuteChorus;

    const resolveRemaining = remaining();
    if (resolveRemaining <= 0) return null;
    const target = await withTimeout(
      resolveTarget(spec.operation, env, resolveRemaining, preferredResourceId),
      resolveRemaining,
    );
    if (!target) return null;

    const executeRemaining = remaining();
    if (executeRemaining <= 0) return null;
    const result = await withTimeout(
      executeChorus(target, spec, executeRemaining),
      executeRemaining,
    );
    if (!result) return null;

    const additionalContext = formatClaudeHookContext(spec.operation, result);
    if (!additionalContext) return null;
    return {
      hookSpecificOutput: {
        hookEventName: event,
        additionalContext,
      },
    };
  } catch {
    return null;
  }
}
