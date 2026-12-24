# @inixiative/kcp

> One of the [inixiative](https://www.inixiative.com) building blocks. Stop rediscovering what you need to build. See [all the projects](https://github.com/inixiative).

**The Kingdom CLI proxy: sign in to Kingdom once, hold scoped Signet credentials locally, and call any operation of any integration they grant (GitHub, Linear, Slack, Notion, Gmail and the rest of the catalog) the same way. Kingdom runs the call, so no provider secret is stored on your machine.**

Long-lived provider credentials never reach your machine, and Kingdom never receives raw `argv`. MIT licensed.

- **Kingdom:** the hosted service that holds provider credentials and runs authorized operations on your behalf.
- **Integration:** a connected provider account (such as a Railway or GitHub account) registered in Kingdom under an owner.
- **Owner:** the user, organization, space, or membership (`OrganizationUser`, `SpaceUser`) that owns an integration.
- **Signet:** a scoped, revocable grant (from [`@inixiative/signet`](https://github.com/inixiative/signet)) naming which operations on which integration resources this machine may run.
- **Operation:** one thing an integration can do, such as GitHub's `pulls.read` or Linear's `issues.read`.
- **Operation parser:** optional code that turns a familiar CLI's arguments (such as `railway logs ...`) into the same call. None ships yet, so `kcp railway ...`, `kcp gh ...`, `kcp vercel ...`, and `kcp infisical ...` stop on this machine and point you to `kcp call`.

[Quick start](#quick-start) | [Authentication](#authentication-and-signet-enrollment) | [Selectors and routing](#selectors-and-routing) | [Command reference](#command-reference) | [TypeScript API](#typescript-api)

## Quick start

`@inixiative/kcp` requires [Bun](https://bun.sh) (`>= 1.4.4`).

```sh
bun add --global @inixiative/kcp
# or as a library dependency
bun add @inixiative/kcp
```

For the steps below, an integration owner must already have issued you a Signet in Kingdom (or see `--request` under [Login modes](#login-modes)), and you need a Kingdom API token issued for your user in Kingdom (format `<environment>_<model>_<48 hex chars>`, where `<environment>` is the deployment such as `test` or `prod` and `<model>` is `user` for a user token). Enroll your Signets, inspect reachable owners and integrations, check held status, and clear local state when done:

```sh
# 1. Enroll the Signets issued to you, on any integration (prompts [y/N])
#    --token env reads KINGDOM_TOKEN; --token - reads stdin.
export KINGDOM_TOKEN="<your-kingdom-api-token>"
kcp login --token env

# 2. List reachable owners, integration IDs, and held Signets ([held ...])
kcp map --token env

# 3. Check held Signets against Kingdom (exits 0 when logged in, 1 otherwise)
kcp status

# 4. Remove this machine's key and Signets for the active Kingdom host
kcp logout
```

## Authentication and Signet enrollment

`--token` logins create a device keypair (`<host>/installation-key.json`) and one file per enrolled Signet (`<host>/signet-<signetId>.json`) under `KCP_HOME` (default `~/.kcp`), partitioned into one subdirectory per Kingdom host with `0700` directory and `0600` file permissions. `<KCP_HOME>/settings.json` records the last logged-in Kingdom URL. `--url URL` sets the Kingdom API origin for `login`, `logout`, `status`, and `map`; when omitted, KCP falls back in order to `KINGDOM_URL`, the URL saved in `<KCP_HOME>/settings.json`, and `https://api.kingdom.inixiative.com`.

### Login modes

`--name NAME` labels the enrollment, Signet request, or paired installation in Kingdom (default `KCP on <hostname>`).

**`kcp login --token -|env [--yes] [--name NAME] [--url URL]`** authenticates as the user who owns the Kingdom API token. KCP selects active Signets issued directly to your user, on any integration, that are not already held locally, lists them on stderr, and asks before enrolling. `--yes` enrolls all of them:

```text
Signets issued to you that KCP would enroll on this machine:
  Acme Railway logs  --signet 01a196f0-a68e-7d81-a8cd-000000000011  (railway 01a196f0-a68e-7d81-a8cd-000000000001)
Enroll these 1? [y/N]
```

Pass `--yes` to skip the prompt when non-interactive or when `--token -` consumed stdin.

- **`kcp login --token -|env --request -i INTEGRATION_ID --operation OP [--operation OP...] [--name NAME] [--url URL]`:** Requests a new ongoing Signet covering every resource Kingdom currently tracks on `INTEGRATION_ID` (`-i` or `--integration`) for the named `--operation` keys, prints the review code to stderr, waits for the owner to approve, and saves the collected credential.
- **`kcp login [--url URL] [--name NAME] [--organization SLUG|ID] [--no-open]`:** Browser pairing that registers this machine as a KCP installation (writing `<host>/installation.json`). On macOS it opens the approval URL unless `--no-open` is passed; `--organization` pre-selects an organization owner. Until `kcp` is a declared provider in [`@inixiative/integrations`](https://github.com/inixiative/integrations) and Kingdom, this command exits with an error directing you to `--token` or `--signet`.
- **`kcp login --signet FILE` / `kcp login --signet SIGNET_ID [--token -|env] [--name NAME] [--url URL]`:** Given a file path (an owned `0600` regular JSON file), validates the credential, checks that the private key file named by its `keyFile` field exists on disk, copies the credential into `<KCP_HOME>/<host>/signet-<signetId>.json` (where `<host>` is taken from the file's top-level `url` field; `--url` and `--name` have no effect for a file) without moving `keyFile`, and saves that `url` to `<KCP_HOME>/settings.json`. Given a Signet UUID with `--token -|env`, enrolls that single Signet as the API token's user without a confirmation prompt. Given a Signet UUID without `--token`, enrollment ignores `--name` and requires a paired KCP installation, so it cannot succeed in `v0.4.0` until browser pairing is supported.

### Token handling rules

`--token` accepts only `-` (read from stdin) or `env` (read `KINGDOM_TOKEN`). Passing a literal token string on the command line is rejected before any network call so secrets never enter shell history or process lists. `KINGDOM_TOKEN` is ignored unless `--token env` is explicitly passed; passing `--token env` to `logout` or `status` only checks that `KINGDOM_TOKEN` is non-empty, and neither command sends it. API tokens authorize only Kingdom's own user routes (`kcp login`, `kcp map`), are never written to disk, and never reach an integration.

### Inspecting state and logging out

**`kcp status [--url URL]`** syncs any newly granted installation Signets first for a paired installation (recording any failure in an optional `syncError` string), then asks Kingdom to describe each held Signet (its operations and the resources they reach). It prints JSON to stdout and exits `0` when `loggedIn` is `true` (at least one Signet held or a pairing exists), or `1` otherwise:

```json
{
  "url": "https://api.kingdom.inixiative.com",
  "loggedIn": true,
  "installation": null,
  "pairingSupported": false,
  "signets": [
    {
      "signetId": "01a196f0-a68e-7d81-a8cd-000000000011",
      "integrations": [{ "integrationId": "01a196f0-a68e-7d81-a8cd-000000000001", "provider": "railway" }],
      "owner": { "ownerModel": "Organization", "userId": null, "organizationId": "01a196f0-a68e-7d81-a8cd-000000000100", "spaceId": null },
      "status": "described",
      "renewalExpiresAt": "2027-06-01T00:00:00.000Z"
    }
  ]
}
```

Per-Signet `status` is `described`, `revoked`, or `unavailable`; `renewalExpiresAt` is when the Signet's stored renewal credential expires; `installation` holds `{ integrationId, signetId, owner }` when paired, or `null`; `pairingSupported` is `true` once `kcp` is a declared provider in `@inixiative/integrations` (`false` in `v0.4.0`).

**`kcp map [--json] --token -|env [--url URL]`** reads every owner you belong to and each owner's integrations and resources in batched Kingdom requests. Owners returning `403` or `404` are omitted. Any integration reached by a held Signet that does not appear in your owner lists appears under `Shared with you` (`owner: null`), listing its held Signet IDs. Default output is compact text (`--json` prints the same owner-to-integration array as JSON):

```text
Personal  User:01a196f0-a68e-7d81-a8cd-000000000200::
  (no integrations)
Acme (yours)  OrganizationUser:01a196f0-a68e-7d81-a8cd-000000000200:01a196f0-a68e-7d81-a8cd-000000000100:
  (no integrations)
Acme  Organization::01a196f0-a68e-7d81-a8cd-000000000100:
  railway  Acme Railway  -i 01a196f0-a68e-7d81-a8cd-000000000001  [held 01a196f0-a68e-7d81-a8cd-000000000011]
```

Each owner line ends with its key, `<ownerModel>:<userId>:<organizationId>:<spaceId>`, with unused slots left empty (the `Shared with you` line ends with `shared`). Copy the `-i <id>` from an integration line into a proxied command.

**`kcp logout [--url URL]`** withdraws any open pairing registration in Kingdom, deletes `<KCP_HOME>/<host>/` (keypair, `installation.json`, and all held Signet files), prints the removal summary JSON to stdout, and prints on stderr the Signet IDs (and paired KCP integration ID, if any) that the owner should revoke in Kingdom. It exits `1` if Kingdom refused the withdrawal, `0` otherwise.

## Calling an integration

```sh
kcp operations            # every call this machine's Signets grant
kcp operations linear     # one integration's

kcp call github pulls.read --on inixiative/kingdom --input '{"pullNumber":12}'
kcp call linear issues.read --input '{"issueId":"WEB-12"}'
```

- **`kcp operations [INTEGRATION]`** (exits `1` when Kingdom didn't fully answer for a held Signet, since the list may be short) prints JSON: each operation, the resources it is granted `on`, and its `input` as JSON Schema. A list is cut at `limit`, 20 unless you ask for up to 50. Grants that are held rather than called, such as events and model logins, are left out.
- **`kcp call <integration> <operation>`** makes one call and prints its result as JSON.
  - `--on` takes a resource's name or ID. Leave it out when the operation is granted on only one, and KCP could read all that is granted.
  - `--input` takes a JSON object with the operation's own fields. It cannot change the resource.
- The integration is its catalog name (`linear`, `gmail`) or its family's (`github`, `google`). Several of one family: choose with `-i`.
- When Kingdom can't say what a held Signet may do, nothing is sent unless `-i` or `--signet` chose the integration and `--on` the resource. An expired Signet reaches nothing: KCP goes on without it and says so.
- An operation no held Signet grants is refused here. Kingdom checks every call again and is the one that decides.
- Nothing in KCP is written for one integration. A new one in [`@inixiative/integrations`](https://github.com/inixiative/integrations) is callable once KCP takes that release.

## Selectors and routing

Selector flags come before `call` or the CLI's name; everything after it is that command's own.

| Binary | Provider family |
| --- | --- |
| `railway` | `railway` |
| `gh` | `github` |
| `vercel` | `vercel` |
| `infisical` | `infisical` |
| `call <integration>` | the one named |

`git` is refused because git commands read the local working tree and belong in a local credential helper, not remote execution (not built yet). Any other binary is refused before any network call.

### Selector flags

| Flag combination | Target selected |
| --- | --- |
| `-i <UUID>` | Exact integration (`integrationId`). |
| `-o <UUID>` | Organization owner (`Organization`). |
| `-s <UUID>` | Space owner (`Space`); add `-o <ORG>` to pin its organization. |
| `-u <UUID>` | User owner (`User`). |
| `-o <ORG> -u <USER>` | Organization membership (`OrganizationUser`). |
| `-s <SPACE> -u <USER>` | Space membership (`SpaceUser`); add `-o <ORG>` to pin its organization. |
| `--signet <UUID>` | Exact held Signet (`--signet=<UUID>` also accepted). |

Every selector value must be a valid UUID. Passing the same selector flag twice with different IDs, passing an unknown `-*` flag before the binary, or passing `--token` as a selector fails before any network call. `--url` is a session-command flag (`login`, `logout`, `status`, `map`), not a proxied-command selector (see [Authentication and Signet enrollment](#authentication-and-signet-enrollment) for URL fallback order).

### Repository mapping (`.foundry/kcp.json`)

Commit `.foundry/kcp.json` in a git repository to set per-provider defaults for teammates and agents:

```json
{
  "providers": {
    "railway": { "organizationId": "01a196f0-a68e-7d81-a8cd-000000000100" },
    "github": { "integrationId": "01a196f0-a68e-7d81-a8cd-000000000003" }
  }
}
```

- `providers`: map from provider family (`github`, `google`, `railway` and the like, not one provider inside a family such as `gmail`) to a route object with at least one UUID key among `integrationId`, `organizationId`, `spaceId`, and `userId`. Unknown keys, unknown provider names, empty route objects, and non-UUID strings fail validation.
- Lookup boundary: walks upward from `cwd` to the first directory containing `.git`, returning the nearest `.foundry/kcp.json` inside that repository. Outside a git repo, or if the walk reaches `$HOME` or the filesystem root without finding `.git`, it returns `null` and reads nothing.

### Routing precedence

KCP resolves a proxied command against the integrations reachable by this machine's held Signets (a Signet spanning multiple integrations counts once per integration) in five steps:

1. **`--signet`:** Must be held locally, match `-i` when given, and reach the CLI's provider family. If that Signet spans multiple integrations of the same family without `-i`, KCP stops and lists each `-i <id>` candidate.
2. **`-i`:** Selects that integration if its provider matches the CLI family; if no Signet is held on it, KCP tells you to ask the integration's owner to grant this machine a Signet.
3. **Owner flags (`-o`, `-s`, `-u`):** Matches integrations of the CLI's family whose known owner matches the flags. One integration resolves; multiple list each `-i <id>`; zero tell you to ask the owner for a Signet.
4. **Repository mapping (`.foundry/kcp.json`):** Applied only when no selector flags were supplied.
5. **Single matching integration:** When no flags and no project mapping apply, resolves if exactly one integration of the CLI's family is reachable; multiple list each `-i <id>`; zero tell you to ask the owner for a Signet.

Contradictory selectors are always refused rather than silently overridden: passing owner flags beside `--signet` or `-i` fails if the owner disagrees or if this machine does not know the chosen target's owner.

Multiple Signets held on the same integration count as one integration match. Once routing picks the integration and an operation parser produces the typed operation and target resource, KCP picks the Signet to run through: if only one Signet is held on that integration, KCP uses it and lets Kingdom authorize; if several are held, KCP picks the first (in sorted Signet ID order) whose described grants cover that operation and resource, or stops and lists each `--signet <id>` if none does.

## Command reference

Full CLI command synopsis (from `kcp --help`):

```text
kcp login [--url URL] [--name NAME] [--organization SLUG|ID] [--no-open]
kcp login --token -|env [--signet SIGNET_ID | --yes] [--url URL]
kcp login --token -|env --request -i INTEGRATION_ID --operation OP [--operation OP…]
kcp login --signet FILE|SIGNET_ID [--token -|env] [--url URL]
kcp logout [--url URL]
kcp status [--url URL]
kcp map [--json] --token -|env [--url URL]

kcp operations [INTEGRATION]
kcp [selectors] call <integration> <operation> [--on RESOURCE] [--input JSON]
kcp [selectors] <railway|gh|vercel|infisical> <args…>
  -i INTEGRATION_ID   -o ORGANIZATION_ID   -s SPACE_ID   -u USER_ID
  -o ORG -u USER      organization membership
  -s SPACE -u USER    space membership
  --signet SIGNET_ID  that exact grant
```

Running `kcp` with no arguments prints the usage text and exits `1`; `kcp help`, `kcp --help`, and `kcp -h` exit `0`.

## TypeScript API

`@inixiative/kcp` exports its session, reach, selector, project-mapping, routing, execution, and secret-redaction helpers from its root entrypoint (`.` -> `src/index.ts`).

The example below parses an Acme Railway invocation with `parseCommand`, routes it across two held Signets on Acme's Railway integration with `resolveRoute` (which returns `resolved`, `ask`, `ambiguous`, or `error`), selects the Signet that grants a hand-written example operation with `chooseSignet`, and scrubs a secret with `redactSecrets`:

```ts
import { chooseSignet, parseCommand, redactSecrets, resolveRoute, type Reachable, type SignetGrants } from '@inixiative/kcp';

const acmeOrgId = '01a196f0-a68e-7d81-a8cd-000000000100';
const railwayIntegrationId = '01a196f0-a68e-7d81-a8cd-000000000001';
const apiServiceId = '01a196f0-a68e-7d81-a8cd-000000000021';
const readSignetId = '01a196f0-a68e-7d81-a8cd-000000000011';
const statusSignetId = '01a196f0-a68e-7d81-a8cd-000000000012';

const acmeOwner = {
  ownerModel: 'Organization' as const,
  userId: null,
  organizationId: acmeOrgId,
  spaceId: null,
};

// Each held Signet entry carries integration reachability plus its described grants
const held: (Reachable & SignetGrants)[] = [
  {
    integrationId: railwayIntegrationId,
    provider: 'railway',
    owner: acmeOwner,
    signetId: readSignetId,
    resources: [{ id: apiServiceId, operations: ['logs.read'] }],
  },
  {
    integrationId: railwayIntegrationId,
    provider: 'railway',
    owner: acmeOwner,
    signetId: statusSignetId,
    resources: [{ id: apiServiceId, operations: ['status.read'] }],
  },
];

// 1. Parse selectors and split off the CLI arguments untouched
const cmd = parseCommand(['-o', acmeOrgId, 'railway', 'logs', '--service', 'api']);
// { selection: { owner: { ownerModel: 'Organization', organizationId: acmeOrgId } },
//   binary: 'railway', family: 'railway', args: ['logs', '--service', 'api'] }

// 2. Resolve to one integration and its sorted held Signet IDs
const route = resolveRoute({
  family: cmd.family,
  selection: cmd.selection,
  reachable: held,
});
// { status: 'resolved', via: 'owner', integrationId: railwayIntegrationId,
//   signetIds: [readSignetId, statusSignetId] }
// `via` names the precedence step that resolved the route: 'signet' | 'integration' | 'owner' | 'project' | 'single'

// 3. Pick the Signet covering a hand-written example operation for illustration
if (route.status === 'resolved') {
  const candidates = route.signetIds.flatMap((id) =>
    held.filter((entry) => entry.signetId === id && entry.integrationId === route.integrationId),
  );
  const pick = chooseSignet(candidates, { operation: 'logs.read', resourceId: apiServiceId }, cmd.family);
  // { status: 'chosen', signet: { ..., signetId: readSignetId } }
  console.log(pick.status === 'chosen' ? pick.signet.signetId : pick.reason);
}

// 4. Scrub Kingdom tokens, Signet renewal credentials, and API tokens from stderr text
const safe = redactSecrets(`failed with token signet_renew_${'a'.repeat(24)}`);
// "failed with token signet_renew_REDACTED"
```

All value exports from `@inixiative/kcp`:

| Area | Exports |
| --- | --- |
| Kingdom URL & home | `HOSTED_KINGDOM_URL`, `kcpHome`, `savedKingdomUrl`, `saveKingdomUrl`, `defaultKingdomUrl` |
| Session lifecycle | `pairKcp`, `loginWithToken`, `loginWithSignet`, `logout`, `status`, `isExpired`, `pairedInstallation`, `holdGrantedSignets`, `kcpInstallationKind`, `supportedInstallationKind`, `pairedInstallationSchema` |
| Kingdom reach & map | `fetchKingdomReach`, `enrollableSignets`, `signetIntegrationIds`, `providerFamilyOfIntegration`, `kingdomMap`, `formatMap` |
| Selectors & owners | `parseCommand`, `selectionFromIds`, `ownerFromIds`, `ownerMatches`, `providerFamilyOf`, `providerFamilySchema`, `gitRefusal`, `SelectorError` |
| Routing | `resolveRoute`, `chooseSignet` |
| Project config | `findProjectFile`, `readProject`, `projectSelections`, `kcpProjectSchema`, `projectRouteSchema`, `projectFileName` |
| Calls | `grantedOperations`, `operationInput`, `parseCall`, `callBinary`, `integrationNamed`, `providerFamilyNamed`, `noIntegration` |
| Execution & parsers | `runCommand`, `heldReach`, `mergeResources`, `unreadMessage`, `expiredMessage`, `executionError`, `operationParsers`, `isRefused`, `routeMessage`, `RouteError`, `NoOperationsError` |
| Secret redaction | `redactSecrets` (scrubs `kingdom_*`, `signet_renew_*`, and `<environment>_<model>_<48 hex>` API tokens) |

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `KCP_HOME` | `~/.kcp` | Private root directory for `settings.json`, per-host keys, and held Signet credentials. |
| `KINGDOM_URL` | (unset) | Kingdom API origin when `--url` is not passed (see [Authentication and Signet enrollment](#authentication-and-signet-enrollment) for fallback order). |
| `KINGDOM_TOKEN` | (unset) | Kingdom API token, read only when `--token env` is passed. |

## Architecture and limits

`@inixiative/kcp` composes two inixiative libraries (plus `zod` for schema validation): [`@inixiative/integrations`](https://github.com/inixiative/integrations) lists every integration, its operations and their inputs, and [`@inixiative/signet`](https://github.com/inixiative/signet) provides device keypairs, private credential files, and operation execution (`SignetClient.execute`).

- **`operationParsers` is empty:** `kcp gh ...` and the other CLIs throw `NoOperationsError` locally. `kcp call` needs no parser.
- **One result per command:** `SignetClient.execute` returns an executed operation's result as one JSON value after it finishes; output is not streamed.

## Footprint and development

**Footprint (`v0.4.0`):** 2,026 lines (78.2 KB) of production TypeScript across 13 files in `src/`; 1,784 lines (66.9 KB) across 9 files in `test/` (93 tests, 234 assertions across 8 test files). Direct dependencies: `@inixiative/integrations`, `@inixiative/signet`, and `zod` (zero peer dependencies).

```sh
bun install
bun run check       # runs check:all (tsc --noEmit, biome check ., bun test) under inixiative-config bounded (caps run time and memory)
```

## Contributing

Contributions are welcome. Read the [contributing guide](https://github.com/inixiative/.github/blob/main/CONTRIBUTING.md) before you open a pull request. Aron Greenspan and the inixiative project own inixiative. You keep ownership of what you contribute and give them full rights to use it under the contributor agreement.

## License

MIT ([`LICENSE`](./LICENSE)).
