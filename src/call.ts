import { parseArgs } from 'node:util';
import { providers } from '@inixiative/integrations/catalog/providers';
import { declaredOperationInputSchemas } from '@inixiative/integrations/operations/declaredOperationInputSchemas';
import { findProviderOperation } from '@inixiative/integrations/operations/findProviderOperation';
import { operationInputSchemaOf } from '@inixiative/integrations/operations/operationInputSchemaOf';
import { z } from 'zod';
import type { OperationParser, OperationResource } from './operations';
import { familyOfProvider } from './selectors';

const named = (resources: readonly OperationResource[]) =>
  resources.map(({ name, id }) => `  --on ${JSON.stringify(name)}  (${id})`).join('\n');

/** `<operation> [--on RESOURCE] [--input JSON]`, for any integration: nothing here knows which. */
export const parseCall: OperationParser = (args, { resources }) => {
  const { values, positionals } = parseArgs({
    args: [...args],
    options: { on: { type: 'string' }, input: { type: 'string' } },
    allowPositionals: true,
  });
  const [operation, ...extra] = positionals;
  if (!operation) return { refused: 'name an operation; kcp operations lists what you may call' };
  if (extra.length)
    return { refused: `${extra.join(' ')} is left over; an operation's input goes in --input` };

  const granted = resources.filter((resource) => resource.operations.includes(operation));
  if (!granted.length)
    return { refused: `no Signet held here grants ${operation}; kcp operations lists what does` };
  const on = values.on
    ? granted.filter(({ id, name }) => id === values.on || name === values.on)
    : granted;
  const [resource] = on;
  if (!resource)
    return { refused: `${operation} is not granted on ${values.on}. It is on:\n${named(granted)}` };
  if (on.length > 1)
    return { refused: `${operation} is granted on several. Choose one:\n${named(on)}` };

  const input = z.record(z.string(), z.unknown()).safeParse(jsonOf(values.input ?? '{}'));
  if (!input.success)
    return { refused: `--input takes a JSON object, like --input '{"pullNumber":12}'` };
  return { operation, resourceId: resource.id, input: input.data };
};

function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** What an operation takes in `--input`, as JSON Schema; null for one that is held, not called. */
export function operationInput(family: string, operation: string) {
  const schema =
    providers
      .filter((provider) => familyOfProvider(provider) === family)
      .map((provider) => findProviderOperation(provider.key, operation))
      .map((found) => (found ? operationInputSchemaOf(found) : null))
      .find((found) => found !== null) ?? declaredOperationInputSchemas[operation];
  if (!schema) return null;
  const { $schema: _, ...described } = z.toJSONSchema(schema, { io: 'input' });
  return described;
}

export type GrantedOperation = {
  integration: string;
  integrationId: string;
  operation: string;
  on: string[];
  input: NonNullable<ReturnType<typeof operationInput>>;
};

/**
 * Every call the held Signets grant, each with where it may go and what it takes. Grants that are
 * held and not called (events, model logins) declare no input and are left out.
 */
export function grantedOperations(
  reach: readonly {
    integrationId: string;
    provider: string | null;
    resources: readonly OperationResource[];
  }[],
  family?: string,
): GrantedOperation[] {
  const granted = new Map<string, GrantedOperation>();
  for (const { integrationId, provider, resources } of reach)
    for (const { name, operations } of resources)
      for (const operation of operations) {
        if (!provider || (family && provider !== family)) continue;
        const input = operationInput(provider, operation);
        if (!input) continue;
        const key = `${integrationId} ${operation}`;
        const found = granted.get(key) ?? {
          integration: provider,
          integrationId,
          operation,
          on: [],
          input,
        };
        granted.set(key, { ...found, on: [...new Set([...found.on, name])] });
      }
  return [...granted.values()];
}
