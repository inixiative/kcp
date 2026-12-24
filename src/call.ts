import { parseArgs } from 'node:util';
import { providers } from '@inixiative/integrations/catalog/providers';
import { declaredOperationInputSchemas } from '@inixiative/integrations/operations/declaredOperationInputSchemas';
import { findProviderOperation } from '@inixiative/integrations/operations/findProviderOperation';
import { operationInputSchemaOf } from '@inixiative/integrations/operations/operationInputSchemaOf';
import { accessInputSchema } from '@inixiative/signet/contracts';
import { z } from 'zod';
import { mergeResources, type OperationParser, type OperationResource } from './operations';
import { type ProviderFamily, providerFamilyNamed } from './selectors';

const named = (resources: readonly OperationResource[]) =>
  resources.map(({ name, id }) => `  --on ${id}  ${name}`).join('\n');

/** `<operation> [--on RESOURCE] [--input JSON]`, for any integration: nothing here knows which. */
export const parseCall: OperationParser = (args, { resources, mayReachMore }) => {
  const { values, positionals } = parseArgs({
    args: [...args],
    options: {
      on: { type: 'string', multiple: true },
      input: { type: 'string', multiple: true },
    },
    allowPositionals: true,
  });
  const [operation, ...extra] = positionals;
  if (!operation) return { refused: 'name an operation; kcp operations lists what you may call' };
  if (extra.length)
    return { refused: `${extra.join(' ')} is left over; an operation's input goes in --input` };

  if ((values.on?.length ?? 0) > 1 || (values.input?.length ?? 0) > 1)
    return { refused: '--on and --input are given once each' };
  const [onto] = values.on ?? [];
  const [json = '{}'] = values.input ?? [];

  const granted = resources.filter((resource) => resource.operations.includes(operation));
  if (!granted.length)
    return { refused: `no Signet held here grants ${operation}; kcp operations lists what does` };
  if (onto === undefined && mayReachMore)
    return {
      refused: `${operation} may be granted on more than these. Choose one:\n${named(granted)}`,
    };
  const on =
    onto !== undefined ? granted.filter(({ id, name }) => id === onto || name === onto) : granted;
  const [resource] = on;
  if (!resource)
    return {
      refused: `${operation} is not granted on ${JSON.stringify(onto)}. It is on:\n${named(granted)}`,
    };
  if (on.length > 1)
    return { refused: `${operation} is granted on several. Choose one:\n${named(on)}` };

  const input = z.record(z.string(), z.unknown()).safeParse(jsonOf(json));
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
      .filter(({ key }) => providerFamilyNamed(key) === family)
      .map((provider) => findProviderOperation(provider.key, operation))
      .map((found) => (found ? operationInputSchemaOf(found) : null))
      .find((found) => found !== null) ?? declaredOperationInputSchemas[operation];
  if (!schema) return null;
  const { limit } = accessInputSchema.shape;
  const { $schema: _, ...described } = z.toJSONSchema(schema.extend({ limit }), { io: 'input' });
  return described;
}

export type GrantedOperation = {
  integration: string;
  integrationId: string;
  operation: string;
  on: { id: string; name: string }[];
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
  family?: ProviderFamily,
): GrantedOperation[] {
  const integrations = Map.groupBy(
    reach.filter(({ provider }) => provider && (!family || provider === family)),
    ({ integrationId }) => integrationId,
  );
  return [...integrations].flatMap(([integrationId, held]) => {
    const resources = mergeResources(held.flatMap((item) => item.resources));
    const integration = held[0]?.provider ?? '';
    return [...new Set(resources.flatMap(({ operations }) => operations))].flatMap((operation) => {
      const input = operationInput(integration, operation);
      if (!input) return [];
      const on = resources
        .filter(({ operations }) => operations.includes(operation))
        .map(({ id, name }) => ({ id, name }));
      return [{ integration, integrationId, operation, on, input }];
    });
  });
}
