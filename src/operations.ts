import type { ProviderFamily } from './selectors';

/** A resource of the resolved integration a parser may name, as `access/describe` reports it. */
export type OperationResource = {
  id: string;
  name: string;
  kind: string;
  /** The operations a held Signet grants on it. */
  operations: readonly string[];
};

/** A command parsed into one declared operation's typed input; Kingdom never sees the argv. */
export type ParsedOperation = {
  operation: string;
  resourceId: string;
  input: Record<string, unknown>;
};

/** A command that doesn't parse into any operation's input: nothing to grant, so nothing is sent. */
export type RefusedOperation = { refused: string };

export type OperationParser = (
  args: readonly string[],
  context: {
    binary: string;
    resources: readonly OperationResource[];
    /** Some of what is reachable couldn't be read, so the only resource seen may not be the only one. */
    mayReachMore: boolean;
  },
) => ParsedOperation | RefusedOperation;

/** One parser per provider family whose own CLI KCP stands in for. None is written yet. */
export const operationParsers: Partial<Record<ProviderFamily, OperationParser>> = {};

export class NoOperationsError extends Error {
  constructor(readonly family: ProviderFamily) {
    super(
      `KCP can't turn ${family} CLI commands into operations yet. kcp operations lists the calls you may make, and kcp call makes one`,
    );
  }
}

export const isRefused = (parsed: ParsedOperation | RefusedOperation): parsed is RefusedOperation =>
  'refused' in parsed;

/** Each resource once, with every operation the Signets holding it grant between them. */
export function mergeResources(resources: readonly OperationResource[]): OperationResource[] {
  const merged = new Map<string, OperationResource>();
  for (const resource of resources) {
    const operations = [...(merged.get(resource.id)?.operations ?? []), ...resource.operations];
    merged.set(resource.id, { ...resource, operations: [...new Set(operations)] });
  }
  return [...merged.values()];
}
