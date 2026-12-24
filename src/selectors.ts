import { findProvider } from '@inixiative/integrations/catalog/findProvider';
import { providers } from '@inixiative/integrations/catalog/providers';
import { providerSchema } from '@inixiative/integrations/contracts';
import { findProviderOperation } from '@inixiative/integrations/operations/findProviderOperation';
import type { OwnerRef } from '@inixiative/signet/contracts';
import { z } from 'zod';

/** The CLIs KCP proxies, by the provider family whose integration runs them. */
const binaryFamilies = {
  railway: 'railway',
  gh: 'github',
  vercel: 'vercel',
  infisical: 'infisical',
} as const;

/** Every integration in the catalog, and every CLI KCP proxies. */
export const providerFamilySchema = z.enum([
  ...new Set([
    ...providers.map(({ key, integrationFamily }) => integrationFamily ?? key),
    ...Object.values(binaryFamilies),
  ]),
]);
export type ProviderFamily = z.infer<typeof providerFamilySchema>;

/**
 * What Kingdom calls an integration's provider: its family (`gmail` is `google`), else its own key
 * (`linear`). Null for a name nothing in the catalog has.
 */
export function providerFamilyNamed(name: string | null | undefined): ProviderFamily | null {
  const provider = providerSchema.safeParse(name);
  const family = provider.success ? findProvider(provider.data)?.integrationFamily : null;
  const parsed = providerFamilySchema.safeParse(family ?? name);
  return parsed.success ? parsed.data : null;
}

/**
 * The integration a person named. A provider whose family has another with the same operations is
 * refused: Kingdom names only the family, so nothing here could tell which one a call would reach.
 */
export function integrationNamed(name: string | undefined): ProviderFamily {
  const family = providerFamilyNamed(name);
  if (!family) throw new SelectorError(noIntegration(name));
  const relatives = providers.filter((other) => providerFamilyNamed(other.key) === family);
  const own = relatives.find(({ key }) => key === name);
  const alike = relatives.find(
    ({ key }) =>
      own &&
      key !== name &&
      own.operations.some((operation) => findProviderOperation(key, operation.key)),
  );
  if (alike)
    throw new SelectorError(
      `${name} and ${alike.key} share operations, and KCP can't tell which an integration is. Say ${family}, and choose with -i`,
    );
  return family;
}

/** `kcp call <integration> <operation>`: any operation, with no CLI of its own to stand in for. */
export const callBinary = 'call';

/**
 * `git push` and `git fetch` read the local working tree, so they run on this machine with a
 * short-lived credential from KCP's git credential helper, never as a Kingdom `execute`.
 */
export const gitRefusal =
  "KCP doesn't run git through Kingdom: git reads your working tree, so it runs locally with a short-lived credential from KCP's git credential helper, which isn't built yet";

export const providerFamilyOf = (binary: string): ProviderFamily | null =>
  Object.hasOwn(binaryFamilies, binary)
    ? binaryFamilies[binary as keyof typeof binaryFamilies]
    : null;

/**
 * An owner named by flags. Ids the flags didn't give stay absent, so a `-s` alone matches a Space
 * in whichever organization holds it.
 */
export type OwnerSelector = Pick<OwnerRef, 'ownerModel'> &
  Partial<Pick<OwnerRef, 'userId' | 'organizationId' | 'spaceId'>>;

/** Where a command should run, as the flags name it, before routing looks at what exists. */
export type Selection = {
  signetId?: string;
  integrationId?: string;
  owner?: OwnerSelector;
};

export type ParsedCommand = {
  selection: Selection;
  binary: string;
  family: ProviderFamily;
  args: string[];
};

export class SelectorError extends Error {}

const uuid = z.uuid();
const flagKeys = {
  '-i': 'integrationId',
  '-o': 'organizationId',
  '-s': 'spaceId',
  '-u': 'userId',
  '--signet': 'signetId',
} as const;
type SelectorFlag = keyof typeof flagKeys;
type FlagKey = (typeof flagKeys)[SelectorFlag];
export type SelectorIds = Partial<Record<FlagKey, string>>;

/**
 * The owner the id flags name: `-o` with `-u` is the membership, `-s` with `-u` the space
 * membership; `-o` alongside `-s` only says which organization the space is in.
 */
export function ownerFromIds(
  ids: Pick<SelectorIds, 'organizationId' | 'spaceId' | 'userId'>,
): OwnerSelector | undefined {
  const { organizationId, spaceId, userId } = ids;
  const ownerModel = spaceId
    ? userId
      ? 'SpaceUser'
      : 'Space'
    : organizationId
      ? userId
        ? 'OrganizationUser'
        : 'Organization'
      : userId
        ? 'User'
        : null;
  if (!ownerModel) return undefined;
  return {
    ownerModel,
    ...(userId ? { userId } : {}),
    ...(organizationId ? { organizationId } : {}),
    ...(spaceId ? { spaceId } : {}),
  };
}

/** A Selection from validated ids. */
export function selectionFromIds(ids: SelectorIds): Selection {
  for (const [key, value] of Object.entries(ids))
    if (value !== undefined && !uuid.safeParse(value).success)
      throw new SelectorError(`${flagFor(key)} takes a UUID, not ${JSON.stringify(value)}`);
  const owner = ownerFromIds(ids);
  return {
    ...(ids.signetId ? { signetId: ids.signetId } : {}),
    ...(ids.integrationId ? { integrationId: ids.integrationId } : {}),
    ...(owner ? { owner } : {}),
  };
}

const flagFor = (key: string) =>
  Object.entries(flagKeys).find(([, value]) => value === key)?.[0] ?? key;

export const noIntegration = (name: string | undefined) =>
  `${name ? `No integration is called ${name}` : 'Name the integration to call'}; kcp operations lists the calls you may make`;

/**
 * `kcp [selectors] <cli> <args…>`: selector flags come first; the first other word is the CLI, and
 * everything after it is that CLI's, untouched.
 */
export function parseCommand(argv: readonly string[]): ParsedCommand {
  const ids: SelectorIds = {};
  let index = 0;
  for (let word = argv[0]; word !== undefined; word = argv[++index]) {
    const [flag, inline] = word.startsWith('--') ? word.split(/=(.*)/s) : [word];
    const key = flag && Object.hasOwn(flagKeys, flag) ? flagKeys[flag as SelectorFlag] : null;
    if (flag === '--token')
      throw new SelectorError(
        "--token is not an integration selector: a Kingdom API token never reaches an integration, only Kingdom's own API (kcp map --token). Choose a grant with --signet",
      );
    if (!flag || !key) {
      if (word.startsWith('-')) throw new SelectorError(`Unknown selector ${word}`);
      break;
    }
    const value = inline ?? argv[++index];
    if (value === undefined || (inline === undefined && value.startsWith('-')))
      throw new SelectorError(`${flag} needs an id`);
    if (ids[key] !== undefined && ids[key] !== value)
      throw new SelectorError(`${flag} was given twice with different ids`);
    ids[key] = value;
  }
  const binary = argv[index];
  if (!binary) throw new SelectorError('Name the CLI to run, for example: kcp railway logs');
  if (binary === 'git') throw new SelectorError(gitRefusal);
  if (binary === callBinary) {
    const family = integrationNamed(argv[index + 1]);
    return { selection: selectionFromIds(ids), binary, family, args: argv.slice(index + 2) };
  }
  const family = providerFamilyOf(binary);
  if (!family)
    throw new SelectorError(
      `KCP does not proxy ${binary}; it runs ${Object.keys(binaryFamilies).join(', ')}, and kcp call reaches every other integration`,
    );
  return { selection: selectionFromIds(ids), binary, family, args: argv.slice(index + 1) };
}
