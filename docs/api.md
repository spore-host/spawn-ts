# API reference — `SpawnClient`

`SpawnClient` is the public entry point. Import from the package root:

```ts
import { SpawnClient, MockProvider, EC2Provider } from "spawn-ts";
```

> **Generated reference:** this page is a hand-written tour of the API. For the
> full, always-in-sync reference generated from the source types, see the
> [**TypeDoc API reference**](https://spore-host.github.io/spawn-ts/api/) —
> every exported class, function, and type from `src/index.ts`. Regenerate it
> locally with `npm run docs` (output lands in `dist/api/`).

## Construction

```ts
new SpawnClient(options?: ClientOptions)
```

| Option | Type | Default | Notes |
|--------|------|---------|-------|
| `provider` | `Provider` | `new MockProvider()` | Compute backend. |
| `clock` | `"real" \| number` | `"real"` | A number is a sim-speed multiplier (`60` = 1 sim-minute/sec). Real providers are pinned to realtime. |
| `startMs` | `number` | fixed 2026-07-20 epoch | Sim clock start; fixed default keeps demos reproducible. |
| `lifecycle` | `"observe" \| "simulate"` | `"simulate"` for a `MockProvider`, `"observe"` otherwise | What the monitor loop does with a lifecycle decision. `"simulate"` throws on a non-mock provider. |

## Lifecycle loop

```ts
client.startMonitor(intervalMs = 250);  // begin the monitor loop
client.stopMonitor();
await client.step(by);                   // advance sim clock by a duration + one tick
```

`step` accepts a Go-form duration string (`"4h"`) or milliseconds. Use it in
tests to fast-forward without wall time.

**On EC2 (and substrate) the loop only observes** (`client.lifecycleMode ===
"observe"`): it refreshes the list, emits TTL and cost warnings, and advances
sweeps, queues and job arrays this client started. It never stops, hibernates
or terminates an instance on a lifecycle rule. spored on the instance and the
out-of-band reaper enforce lifetimes; a browser has no activity signal for idle,
and an enforcer that only runs while a tab is open is a second, weaker one
(#126). The lifecycle engine runs and acts only over a `MockProvider`, where the
sim clock is the activity signal.

## Operations

```ts
await client.launch(input: LaunchInput, opts?: { signal?: AbortSignal }): Promise<ManagedInstance>;
await client.refresh(): Promise<ManagedInstance[]>;
client.list(): ManagedInstance[];              // last refreshed snapshot
await client.get(nameOrId): Promise<ManagedInstance | null>;   // read-only
await client.terminate(instanceId, reason?);
await client.stop(instanceId, reason?);
await client.start(instanceId);
await client.hibernate(instanceId);
await client.extend(instanceId, by): Promise<number>; // returns new deadline (ms)
                                                      // floored at now+by; nudges spored
await client.signalComplete(instanceId);        // mock only: fire the completion action
```

**Every method that changes an instance takes its instance id** and rejects a
Name (#128). A Name is a label, not an identity: a relaunch, a reused CLI name
or another user's instance can share it, and acting on "the first instance
called `test`" terminated a dead `test` while the live one kept billing.
`get(nameOrId)` still reads by Name, resolved as Go's `resolveInstance` does:
live instances only, case-insensitive, a single running match wins a tie, and a
Name that is still ambiguous throws `AmbiguousNameError` with the candidate ids.

`signalComplete` throws on anything but a simulated provider: on EC2, spored
runs the on-complete action when the completion file appears.

### Errors and list state (#125)

Every operation above rejects with a **`SpawnError`**:

| Field | Meaning |
|-------|---------|
| `operation` | `"list"`, `"launch"`, `"stop"`, `"start"`, `"hibernate"`, `"terminate"`, `"extend"`, `"signalComplete"` or `"monitor"` |
| `instanceId` | the instance acted on, when there was one |
| `code` | the AWS error code (`UnauthorizedOperation`, `IncorrectInstanceState`, `UnsupportedHibernationConfiguration`, `ExpiredToken`, …) when `aws` is true; otherwise spawn-ts's own (`InvalidInstanceId`, `InstanceNotFound`, `AmbiguousName`, `NotSimulated`, `NoTtl`, `InvalidDuration`, `LaunchRefused`, `NetworkError`, `Aborted`, `TeardownRunning`, `Unknown`) |
| `aws` | whether `code` came from AWS |
| `httpStatus`, `requestId` | from the AWS response, for support |
| `cause` | the original error; `message` is unchanged from it |

An action resolves only when its provider call succeeded. The refresh after it
does not turn that success into a failure; a failed refresh is reported instead.

**`refresh()` rejects when the list can't be read, and never resolves to an
empty list for a failed `DescribeInstances`.** `EC2Provider.list` reads every
page. `client.listState` is `{ status: "loading" | "ok" | "error", instances,
checkedAtMs?, error? }`. On `"error"`, `instances` is the last list that loaded
(or empty if none did), so a UI can say "couldn't check" instead of "you have no
instances". `list()` returns the same last good list.

A failure nobody awaited (a monitor tick, a post-action refresh) is emitted as an
`{ type: "error", error: SpawnError }` event, never as an unhandled rejection.
`describeSpawnError(e)` gives one plain sentence naming the action, which is what
the Dashboard shows.

`LaunchInput` accepts `name`, `instanceType`, `region`, `ami`, `keyPair`,
`spot`, `ttl`, `idleTimeout`, `hibernateOnIdle`, `idleCpuPercent`, `costLimit`,
`pricePerHour`, `onComplete`, `completionFile`, `completionDelay`, `plugins`,
`allowUnbounded` and `clientToken`. Durations are Go-form strings or ms.

> **`clientToken`** is the launch intent's RunInstances idempotency token
> (spore-host#673). Mint one per thing the user means to launch with
> `newLaunchToken()` and pass the same one on every attempt at it: concurrent
> `launch()` calls with one token share a single request, and EC2 returns the
> instance a settled earlier attempt created instead of launching another. Mint
> a new one when the user changes what they're launching, and after a failure
> that `isAmbiguousLaunchError(err)` says was definite (a 4xx left nothing
> behind; a created-then-terminated instance is what the old token would
> return). Keep it after an ambiguous one (network, 5xx), so the retry finds
> the instance if it exists. Absent: a fresh token per call, as Go does.

### What a real launch picks (Go parity, #129)

`EC2Provider` chooses as Go's `GetRecommendedAMI` does (`pkg/aws/ami.go`). The
choices are pinned by vectors rendered from spawn v0.150.0
(`src/aws/testdata/launch-parity.go.json`).

| | spawn-ts | Go source |
|---|---|---|
| Architecture | EC2 `DescribeInstanceTypes`; offline fallback `archForInstanceType`. trn/inf are **x86_64** | `resolveArchitecture`, `DetectArchitecture` |
| NVIDIA GPU types (`isNvidiaGpuInstance`, Go's exact family set) | the DLAMI "Base OSS Nvidia Driver GPU AMI (Amazon Linux 2023)" via Go's SSM parameter (`GPU_AMI_PARAMETERS`); failure refuses the launch | `DetectGPUInstance`, `GetAL2023AMI` |
| Everything else, Trainium and Inferentia included | Amazon Linux 2023 for the architecture (DescribeImages, kernel 6.1). Go gives Neuron the CPU image too; pass `ami` for the Neuron DLAMI | `GetAL2023AMI` |
| `hibernateOnIdle` or `onComplete: "hibernate"` | refused unless EC2 says the type hibernates; then `HibernationOptions.Configured` and an encrypted gp3 root on the AMI's root device, RAM + 10 GiB, never below the AMI's snapshot | `HibernationRequested`, `prepareHibernation`, `buildBlockDevices`, launch preflight |
| Spot whose lifecycle stops or hibernates | refused (spawn-ts makes one-time requests only; Go makes these persistent) | `NeedsStoppable` |
| `ClientToken` | the caller's, else `spawn-ts-<uuid>` | `launchAcrossZones` |

The extra permissions this needs are `ec2:DescribeInstanceTypes` (every launch,
best-effort) and `ssm:GetParameter` on
`arn:aws:ssm:*::parameter/aws/service/deeplearning/ami/*` (GPU launches only).

`stop` and `hibernate` refuse, before any call, what EC2 would refuse:
- an instance that isn't running (`NotRunning`);
- a one-time Spot instance (`OneTimeSpot`, Go's `oneTimeSpotStopError`);
- for hibernate, an instance whose `hibernationConfigured` is false (`NotHibernatable`).

`stopBlocker(inst, action)` exposes the same check, so a UI can hide the button.

> **`plugins`** carries `PluginDeclaration[]` into user-data as
> `/etc/spawn/plugins.json`, which spored reads at boot. Only the seven remote-only
> plugins can be declared this way; anything else makes `launch` **throw before an
> instance exists**, naming every rejected ref and why. See
> [data-movement.md](./data-movement.md#plugins-two-columns-not-one).

> **Cost safety:** on a **real** backend, `launch` throws if _none_ of `ttl`,
> `idleTimeout` or `costLimit` is set, unless `allowUnbounded: true`. If the only
> bounds are `idleTimeout`/`costLimit` it launches but emits a `"warning"` event:
> those are enforced by spored **on** the instance, so they don't survive a failed
> bootstrap, and an instance with no TTL deadline is also skipped by orphan
> detection. Only `ttl` is enforced from outside the box. See
> [`evaluateBounds`](../src/core/bounds.ts). The mock backend never throws.

> **`signal`** abandons a launch before anything is created: it rejects with a
> `SpawnError` of code `Aborted` (its `cause` is the signal's reason), which
> `isAmbiguousLaunchError` calls definite. The code comes from the caller's own
> signal, never from an error's name. The signal is checked before the first AWS
> call and again just before `RunInstances`, and it ends a wait on the
> [lifecycle lease](#the-lifecycle-lease-143). A `RunInstances` already sent is
> not interrupted, and its failure keeps AWS's code. Concurrent calls with one
> `clientToken` share one request, and each caller's signal is its own: a caller
> that aborts is rejected alone, and the request is abandoned only once every
> caller's signal has aborted (a caller with no signal never abandons it). For
> the callers still waiting the launch goes on, so an aborted caller of a
> shared launch should keep its token if it launches the same thing again.

> **`extend`** adds the duration to the current deadline (so stop/start buys
> nothing), but never returns a deadline earlier than `now + by` — extending an
> already-expired instance would otherwise leave it still expired. It writes both
> `spawn:ttl-deadline` and `spawn:ttl`, and asks spored to reload via
> `ssm:SendCommand` (best-effort; a failure is reported, never thrown). See
> [lifecycle.md](./lifecycle.md#the-extend-floor-the-one-exception).

### The lifecycle lease (#143)

Before its one create (`RunInstances`), and after every check that can refuse
the launch, `EC2Provider.launch` marks spawn active in the account's
shared-account lifecycle lease, as Go spawn does. The lease is the DynamoDB
table `spore-host-lifecycle`: one per region, plus `us-east-1` for the global
scope. It matters twice over. The TTL reaper's idle teardown only judges a scope
some creator has marked, so an account where only spawn-ts launches is never
torn down for idleness until spawn-ts marks. And a teardown that holds the lease
blocks the mark, and refuses the launch if it still holds it when the wait
ends (#150), which keeps the launch from racing a teardown that is deleting
spawn's shared resources.

A launch marks what Go's launch marks (`LaunchScopes`, spawn#1743): the launch
region, and also `global` when the instance runs on spawn's IAM, an instance
profile (`iamInstanceProfile`) whose name is one Go's teardown may delete:
`spored-instance-profile` or any `spawn-instance-*`, in any case. A
profile that isn't spawn's, or none, marks only the region: the global teardown
never deletes it, so the launch neither waits on nor is refused by one.

| | |
|---|---|
| Protocol | `MarkActive` from `github.com/spore-host/libs/lifecycle` v0.60.0 (unchanged since v0.57.0), ported in `src/aws/lifecycle.ts`: one `TransactWriteItems` of a `ConditionCheck` that the closing sentinel `table#closing` is absent and an `Update` of `tool#spawn#<scope>` (state `ACTIVE`, epoch+1, `activeAt`, `lastActivityAt`, `pulseAt`, the stamps; `idleSince`, a stale lease and `incomplete` removed) on condition that no live lease exists. A pulse, as Go spawn's launch writes, not a creator mark with an end. |
| Contract | `src/aws/lifecycle.contract.test.ts` replays every request libs sends, and the answer it got, from `src/aws/testdata/lifecycle-markactive.libs-v0.60.0.json`. Regenerate with `scripts/gen-lifecycle-fixtures.sh` (see the [README](../README.md#regenerating-the-go-fixtures)). |
| First mark in a region | creates the table, on demand, tagged `spore-host:managed-by=spore-host`, `spore-host:component=lifecycle`, `spore-host:scope=<region>`, `spore-host:owner=spawn-ts`, `spore-host:schema=1`, `spore-host:created`. Never `spore-host:role=service`. The reaper removes the table once no tool has an item in it. |
| Refuses a launch | only while a teardown is running in a scope it marks: one holds the scope's lease, or is deleting the scope's table (its closing sentinel), all through the wait. As Go's does (`pkg/lifecyclemark` at v0.181.0, `ErrTeardownRunning`, spawn#1726). The launch then rejects with a `TeardownRunningError` (`scope`, `blocker` `"lease"` or `"sentinel"`, `waitedMs`, and the lease's `owner` and `heartbeat` when it read them) and sends no `RunInstances`: the teardown may delete what the instance would use (in the region, a spawn key pair; globally, the instance profile). The scopes after the refused one are not marked. `SpawnClient.launch` rejects with the `SpawnError` code `TeardownRunning`, its `cause` the `TeardownRunningError`; nothing was created, so `isAmbiguousLaunchError` calls it definite. Try again once the teardown has finished. A later launch by the same provider doesn't wait for that teardown again: while a teardown is still in the way it is refused at once, with the same error, and once none is it marks as usual, waits included (a table the teardown deleted is created again). |
| Lets a launch go on | for anything else, as Go's does: the identity may not use the table, DynamoDB is throttling or can't be reached, or the wait ran out on something other than a teardown (the table changing, contention). Each kind of failure is one `warn` through `EC2ProviderOptions.logger` per table region and provider, so a later refusal is never silent. A teardown's refusal is a `debug` line, as the launch's rejection carries it. The default logger sends warnings to `console.warn` (stderr under Node) and drops debug lines, so stdout stays clean. A table the identity was refused is not asked again by that provider; a refusal of one table doesn't stop the other, and neither does a logger that throws. Credentials AWS rejects outright (`ExpiredToken`, `InvalidSignature`, `IncompleteSignature`, `MissingAuthenticationToken`: expired, or not signed as their key signs) are not asked about again at any table of that partition, which would reject them too, and still are at another partition's (#153, as Go's spawn#1682). Credentials one region doesn't know (`UnrecognizedClient`, `InvalidClientTokenId`: an opt-in region the account hasn't enabled, a global-STS session token there, another partition's keys) stop that region's table alone, as a refusal does. No permission fixes either, so their line doesn't name the policy. |
| Bounds each call | to a table at 5 s, the SDK's retries included (Go `callTimeout`). A table that didn't answer in that time, or couldn't be reached at all (a failed DNS lookup or connect; in a browser, any failed `fetch`), is not asked again by that provider for 10 minutes (Go `unreachableFor`, spawn#1743), so a page with no route to `us-east-1` pays the 5 s once per window, not at every launch. Unlike a refusal, that may pass: after the window the table is asked again. |
| Waits | only while something blocks the mark (a teardown's lease, the table being created or deleted): every 10 s, for at most 10 minutes for the whole mark, region and global together. A scope gets what the scopes before it left, and always one attempt. A wait past 30 s in one mark is logged, worded by what it waits for. The launch's `signal` ends it, and the launch then rejects with `Aborted`, not `TeardownRunning`. |
| Caches | a successful mark stands for an hour per provider and scope; concurrent launches (a sweep's members) share one attempt. A launch that joins another's attempt leaves at its own 10-minute bound, and is refused if that attempt is then waiting on a teardown. |
| Skipped | an `endpoint` provider (substrate, localstack); `lifecycleLease: false`; the spore.host infra account `966362334030`; the global scope when the instance profile isn't spawn's, and outside the `aws` partition (GovCloud, China, ISO), whose table in `us-east-1` those credentials can't reach. The partition is the caller's ARN's (from `sts:GetCallerIdentity`, or `identity.userArn`), else the provider's region's (#153, as Go's spawn#1682). |

**Permissions.** A spawn-ts caller needs these on the lifecycle table, as Go
spawn's `RequiredActions` (held to them by
`src/aws/testdata/lifecyclemark.spawn-v0.181.0.json`):

```json
{
  "Sid": "SporeHostLifecycleLease",
  "Effect": "Allow",
  "Action": [
    "dynamodb:ConditionCheckItem",
    "dynamodb:UpdateItem",
    "dynamodb:PutItem",
    "dynamodb:DeleteItem",
    "dynamodb:DescribeTable",
    "dynamodb:CreateTable",
    "dynamodb:TagResource"
  ],
  "Resource": "arn:aws:dynamodb:*:<account>:table/spore-host-lifecycle"
}
```

DynamoDB authorizes a transaction per item action (`ConditionCheckItem` and
`UpdateItem`; `PutItem` because Go counts every action a transaction may hold).
`DescribeTable`, `CreateTable` and `TagResource` make the table on a region's
first mark, and `DeleteItem` removes a closing sentinel a crashed teardown left.
In GovCloud the resource's partition is `aws-us-gov`. Go spawn's
`spawn setup-account` creates the customer-managed policy
`spore-host/spawn-user-lifecycle` with these actions. An identity without them
still launches; its account is "lease unavailable" to the idle teardown, which
then never tears it down for idleness. `LIFECYCLE_LEASE_ACTIONS` and
`LIFECYCLE_LEASE_TABLE_ARN` export the list and the ARN pattern.

Divergences from Go, on purpose:

- Go takes an instance profile by name only. spawn-ts also takes an ARN, and
  judges it by its name (the last segment of its path) when it decides whether
  the launch runs on spawn's IAM.
- Go gives each scope its own 10-minute wait, so a launch blocked in both can
  wait 20. spawn-ts bounds the whole mark at 10, so a launch whose wait was
  spent on the region meets a teardown of the global scope with one attempt,
  and is refused if that teardown holds it then.
- Go marks at the top of `Client.Launch`, because what follows creates security
  groups, key pairs and profiles. spawn-ts creates nothing before
  `RunInstances`, so it marks after the checks, and a refused launch marks
  nothing.
- Go waits for a teardown at most once per process, credentials and scope.
  spawn-ts does so once per provider and scope; a provider's credentials are
  fixed, so for a page or a script that is the same thing.
- Go tells an unreachable table by Go's network errors: a dial or DNS failure,
  or a call past the bound. spawn-ts tells it by Node's error codes for the
  same (`ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED`, `EHOSTUNREACH`, … or any
  failed `getaddrinfo` or `connect`), and in a browser by `fetch`'s
  `TypeError`. A browser gives that one error for every network failure, so a
  connection that broke once made also skips the table for 10 minutes, where Go
  would ask again at the next create.
- Go writes a failed mark to its diagnostic log, once per kind and table region
  per process, and reports the lease in `spawn doctor`. A browser has neither,
  so spawn-ts warns through the logger, once per kind and table, and says what
  each kind means.

## Status notices

The four tag-derived blocks Go's `spawn status` appends
(`cmd/status.go:130-134`). Everything else on a status view reports what you
*configured*; these report what you should *know*.

```ts
import { statusNotices, dnsNotice, lifecycleProtection, sporedUpgrade,
         elasticIpNotice, compareSemver } from "@spore-host/spawn-ts";

statusNotices(inst, nowMs, { eip?, latestSporedVersion? }): Notice[];
// Notice = { kind, level: "info" | "warn", text, detail?: string[] }
```

Pure and SDK-free, so the CLI, the dashboard and the portal render one source
three ways. The Elastic IP *lookup* needs `ec2:DescribeAddresses` and is
therefore separate — `lookupElasticIp(instanceId, opts)` from
[`src/aws/eip.ts`](../src/aws/eip.ts) — while `elasticIpNotice` itself is pure
and takes the result.

| notice | says | source |
|---|---|---|
| `lifecycle-protection` | who enforces the deadline, the deadline, and the **worst-case compute cost** to it | tags |
| `dns` | registration **failed**, with spored's own reason | `spawn:dns-status` + `spawn:dns-error` |
| `elastic-ip` | an EIP is still billing on a **stopped** instance (~$3.60/mo), and the release command | `DescribeAddresses` |
| `spored-upgrade` | the running spored is older than the newest release | `spawn:spored-version` |

> **Absence is never smoothed into reassurance.** Each notice has an input it
> can't do without, and when that input is missing the notice is *omitted*, not
> answered optimistically:
>
> - no `spawn:dns-status` → no notice. It does **not** mean registration
>   succeeded; an older spored simply never wrote the tag.
> - no `latestSporedVersion` → no notice. It does **not** mean spored is current.
>   The value is passed in rather than fetched, because Go's release check hits
>   the GitHub API and that's the embedder's call to make.
> - no `eip` lookup → no notice; a lookup that **fails** is its own `warn`
>   notice naming the error. This is a deliberate divergence from Go's
>   `GetInstanceElasticIP` (`pkg/aws/cleanup.go:219`), which returns `nil, nil`
>   on any API error — making a missing `ec2:DescribeAddresses` permission
>   indistinguishable from a clean bill of health, in the one check whose whole
>   job is catching an unnoticed charge.
>
> The cost ceiling keeps its **"compute only"** label: it excludes EBS and
> network, so presenting it as a total would understate the bill. It's skipped
> entirely when the instance has no recorded price, rather than shown as `$0.00`.

Not ported: the remote `spored status` output these notices are appended *to*
(needs a shell on the box), and Go's fallback of parsing the spored version out
of that output. `compareSemver` is exported and matches `libs/update`'s
comparison exactly, so the two tools never disagree about whether an upgrade
exists.

## Backend + clock

```ts
client.backend;              // { label, isReal }
client.activeProvider;       // the Provider (used to build a CLI ShellCtx)
client.now();                // current clock (ms)
client.setProvider(p);       // swap backends at runtime
client.setSpeed(multiplier); // sim speed (mock only)
```

## Events

```ts
const off = client.on((e: SpawnEvent) => { /* ... */ });
```

`SpawnEvent` is a discriminated union on `type`:

| `type` | Payload |
|--------|---------|
| `instances` | `{ instances: ManagedInstance[] }` — emitted on every refresh. |
| `launched` | `{ instance }` |
| `action` | `{ instance, action, rule, reason }` — a lifecycle action fired. |
| `warning` | `{ instance, rule, message }` |
| `info` | `{ instance, message }` |
| `provider` | `{ label, isReal }` — backend changed. |

## Example

```ts
const spawn = new SpawnClient({ clock: 60 });
spawn.on((e) => { if (e.type === "action") console.log(e.instance, e.reason); });
spawn.startMonitor();

await spawn.launch({ name: "job", ttl: "4h", onComplete: "terminate", pricePerHour: 0.153 });
// The monitor terminates it when the TTL expires, emitting an "action" event.
```
