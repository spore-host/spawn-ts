# Changelog

All notable changes to **spawn-ts** are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

**spawn-ts stays on `0.x.y` indefinitely.** There is no planned 1.0.0, so
breaking changes bump the MINOR version — permanently, not as a pre-release
convention. Read a MINOR bump as "may break you" for the life of the project.

Its version line is **its own**, and deliberately not the Go tool's: at time of
writing spawn-ts is 0.6.x against Go `spawn` v0.97.x, and matching those numbers
would assert a feature correspondence that does not exist. Parity with Go is a
**behavioural** claim with documented divergences, tracked in
[#57](https://github.com/spore-host/spawn-ts/issues/57) — never a claim that two
version strings agree.

## [Unreleased]

## [0.10.1] - 2026-12-20

### Fixed

- **Credentials AWS rejects outright stop the lease marks of their whole
  partition, not one table** ([#153](https://github.com/spore-host/spawn-ts/issues/153),
  the twin of spore-host/spawn#1682). A mark answered `ExpiredToken`,
  `InvalidSignature`, `IncompleteSignature` or `MissingAuthenticationToken`
  refused only that region's table, so the rest of the mark, and every later
  launch by the provider, kept asking the partition's other tables with dead
  credentials. Now no table of that partition is asked again by that provider,
  and its one warning says to renew them rather than naming the lease policy,
  as no permission fixes that. Another partition's tables are still asked, as
  they never knew the credentials.
  - `UnrecognizedClient` and `InvalidClientTokenId` still stop only the
    region's table, as a refusal (`AccessDenied`) does: an opt-in region the
    account hasn't enabled, a global-STS session token there, or another
    partition's keys get them from one region while the rest know the
    credentials. Their line now says the region doesn't know them.
  - `InvalidSignature`, `IncompleteSignature` and `MissingAuthenticationToken`
    were not refusals at all before, so a mark asked their table again at every
    launch.
- **The global scope's partition comes from the caller's ARN first**, then the
  provider's region, then the launch's scopes, as Go spawn's
  `globalReachable` (spore-host/spawn#1682). An `EC2Provider` whose
  `identity.userArn` names another partition than its region now follows the
  ARN.

### Changed

- **The lease follows Go spawn v0.181.0** (`src/aws/testdata/lifecyclemark.spawn-v0.181.0.json`,
  regenerated with `scripts/gen-lifecycle-fixtures.sh 0.60.0 0.181.0`). The
  fixture now also holds which errors reject the credentials and how far,
  each region's partition, and which tables a failed mark stops: its own,
  another of its partition, one of another partition.

## [0.10.0] — 2026-12-19

### Fixed

- **A launch no longer runs into a teardown that holds the lifecycle lease**
  ([#150](https://github.com/spore-host/spawn-ts/issues/150), following
  spore-host/spawn#1726; part of spore-host/spore-host#752). When a teardown
  holds the lease of a scope a launch marks, or is deleting that scope's
  lifecycle table (its closing sentinel), all through the mark's 10-minute
  wait, `EC2Provider.launch` now rejects with the new `TeardownRunningError`
  and sends no `RunInstances`, as Go spawn's launch fails with
  `ErrTeardownRunning`. Until now spawn-ts launched anyway once the wait ran
  out, onto spawn resources (an instance profile, a key pair) the teardown was
  about to delete.
  - The error carries the `scope`, the `blocker` (`lease` or `sentinel`),
    `waitedMs`, and the lease's `owner` and `heartbeat`, and is exported from
    the package. `SpawnClient.launch` rejects with the new `SpawnError` code
    `TeardownRunning`, its `cause` the `TeardownRunningError`;
    `isAmbiguousLaunchError` calls it definite, as nothing was created.
  - The scopes after the refused one are not marked. A later launch by the
    same provider doesn't wait for that teardown again: while a teardown is
    still in the way it is refused at once with the same error, and once none
    is it marks as usual.
  - Every other failure of the lease (a refused table, throttling, DynamoDB
    unreachable, a wait that ran out on anything but a teardown) still lets
    the launch go on, logged once per kind and table. The refusal's own log
    line is now `debug`, as the rejection carries it.

### Changed

- **The lease follows Go spawn v0.179.0** (spore-host/spawn#1743,
  spore-host/spawn#1752):
  - **Each call to a lease table is bounded at 5 s**, the SDK's retries
    included. A table that doesn't answer in that time, or can't be reached
    at all (a failed DNS lookup or connect, a failed `fetch`), is not asked
    again by that provider for 10 minutes, then is. Before, each request could
    hang for 15 s, and an unreachable table was asked again at every launch. A
    refused table is still skipped for the provider's life.
  - **The global scope is marked only when the instance runs on spawn's
    IAM**, as Go's `LaunchScopes`: an instance profile Go's teardown may
    delete (`spored-instance-profile` or any `spawn-instance-*`, in any case;
    an ARN is judged by its name). A launch on a profile of your own marks
    only its region, and neither waits on nor is refused by a global
    teardown, which never deletes that profile.
- **`SpawnErrorCode` gains `TeardownRunning`**, so an exhaustive `switch` over
  it needs a case. With the launch's new rejection (above), that is a change
  of observable behaviour, so the release carrying it is a MINOR.
- **The lease's parity fixtures move to spawn v0.179.0 and libs v0.60.0**, the
  libs that spawn release builds with: `lifecyclemark.spawn-v0.179.0.json` and
  `lifecycle-markactive.libs-v0.60.0.json`. libs's `MarkActive` requests are
  unchanged since v0.57.0, and its fixture is byte-identical. The spawn
  fixture now also holds the call bound, the unreachable window, the
  instance-profile pattern, `LaunchScopes`, and what each kind of failed mark
  does (whether it refuses the launch, and how long its table is skipped), and
  the tests hold spawn-ts to them.

## [0.9.0] — 2026-12-07

### Added

- **A real launch marks the shared-account lifecycle lease, as Go spawn does**
  ([#143](https://github.com/spore-host/spawn-ts/issues/143), part of
  spore-host/spore-host#752). Before `RunInstances`, and after every check that
  can refuse the launch, `EC2Provider.launch` marks spawn active in the DynamoDB
  table `spore-host-lifecycle` for the launch region, and for the global scope
  (in `us-east-1`) when the launch runs on an IAM instance profile
  (`iamInstanceProfile`), as Go marks global where it sets up the profile.
  Until now nothing spawn-ts launched was marked. In an
  account where only spawn-ts launched, every region stayed "lease unavailable"
  and the TTL reaper's idle teardown never fired. In a region another creator
  had marked, a teardown already holding the lease was not fenced by a
  spawn-ts launch (spore-host/spawn#1657).
  - **The protocol is libs `lifecycle.MarkActive` at v0.57.0**, ported in
    `src/aws/lifecycle.ts`: a pulse, as Go spawn's launch writes, not a creator
    mark with an end. The table is created, tagged, on a region's first mark.
    The mark waits only while something blocks it, a teardown's lease above
    all (every 10 s, up to 10 minutes for the whole mark, region and global
    together, where Go allows 10 per scope), and takes over a closing sentinel
    a crashed teardown left.
  - **It is a wire contract with Go.** `scripts/gen-lifecycle-fixtures.sh`
    renders every request libs sends, with the answer libs's in-memory
    DynamoDB gave it, for 15 scenarios, and Go spawn's `pkg/lifecyclemark`
    constants and decisions (v0.171.0). The tests replay them and require the
    same requests. A Go reader then judges a spawn-ts mark as it judges a Go
    one.
  - **It never fails a launch**, as Go's doesn't. Each kind of failure (a
    refusal, a wait on a teardown, a closing table, any other) is logged once
    per table region through the new `EC2ProviderOptions.logger`, and the
    launch goes on. The default logger sends warnings to `console.warn`
    (stderr under Node) and drops debug lines, so stdout stays clean. A wait
    that runs out is reported as what it is: a teardown running now, which may
    delete spawn resources the launch uses. A table the identity was refused
    is not asked again; a refusal of one table doesn't stop the other, and
    neither does a logger that throws.
  - **Skipped** for an `endpoint` provider (substrate), with the new
    `lifecycleLease: false`, in the spore.host infra account `966362334030`,
    and for the global scope outside the `aws` partition.
  - **Permissions**: `dynamodb:ConditionCheckItem`, `UpdateItem`, `PutItem`,
    `DeleteItem`, `DescribeTable`, `CreateTable` and `TagResource` on
    `arn:aws:dynamodb:*:<account>:table/spore-host-lifecycle`. An identity
    without them still launches. See
    [docs/api.md](docs/api.md#the-lifecycle-lease-143).
    `LIFECYCLE_LEASE_ACTIONS` and `LIFECYCLE_LEASE_TABLE_ARN` export them.
  - **New dependency** `@aws-sdk/client-dynamodb`, imported on the first real
    launch only. The page's entry chunks are unchanged. The client is a new
    lazy chunk of 95 kB (26 kB gzipped), and the lease code adds 15 kB (5 kB
    gzipped) to the lazy EC2 chunk.
- **`SpawnClient.launch(input, { signal })` and `Provider.launch(spec, t, { signal })`
  take an `AbortSignal`.** It abandons the launch before anything is created,
  including during a wait on the lease, and rejects with the new `SpawnError`
  code `Aborted` (the signal's reason as `cause`), which
  `isAmbiguousLaunchError` calls definite. The code comes from the caller's
  signal, never from an error's name. A `RunInstances` already sent is not
  interrupted. Callers sharing a `clientToken` abort for themselves: each is
  rejected alone, and the shared request is abandoned only once all of them
  have aborted.
- `SECURITY.md`: report vulnerabilities privately through GitHub's private vulnerability reporting (the repository's Security tab), not public issues.

### Changed

- **A real launch makes DynamoDB calls before `RunInstances`, and can wait up
  to 10 minutes** while a teardown holds the account's lifecycle lease (#143,
  above). Concurrent calls sharing a `clientToken` no longer share the first
  caller's signal: each caller's is its own. That is a change of observable behaviour for an existing caller, so
  the release carrying it is a MINOR. `SpawnErrorCode` gains `Aborted`, so an
  exhaustive `switch` over it needs a case.
- **`spawn:ready-token` is replaced by `spawn:ready-auth` in the post-launch tag
  list** (`POST_LAUNCH_INSTANCE_TAGS` and its Go fixture), following
  [spawn#1603](https://github.com/spore-host/spawn/pull/1603). That change moves DCV
  and web-app session tokens off EC2 tags: spored publishes `spawn:ready-status`, a
  token-free `spawn:ready-url` and `spawn:ready-auth`. Clients mint a token and
  register its SHA-256 on the instance with `spored access-token add` over SSM.
  The tag reserve doesn't change, because spawn-ts launches neither kind of session.
  `docs/integration.md` sets out the client side of the contract for browser
  clients. spawn-ts reads no token from tags. The fixture entry is a hand edit
  ahead of the release. Regenerate it with `scripts/gen-go-fixtures.sh` from the
  first spawn release that includes #1603.

### Fixed

- **Instance actions act on an instance id, never a Name** (#128).
  `SpawnClient.stop`, `start`, `hibernate`, `terminate`, `extend` and
  `signalComplete` now take an instance id and reject anything else. The
  Dashboard's cards passed the instance's Name, and the Name lookup returned
  the first DescribeInstances match. In the portal audit that match was a
  terminated `test`: terminate on the live `test` card hit the dead one, EC2
  accepted it, and the live instance kept billing. A Name lookup that remains
  (`get(nameOrId)`, the terminal's `stop test`) resolves as Go's
  `resolveInstance` does: spawn-managed live instances only, case-insensitive,
  a single running match wins a tie, and anything still ambiguous throws
  `AmbiguousNameError` with the candidate ids. A lookup by id returns
  instances in any state, and doesn't find an instance that isn't
  spawn-managed. `isInstanceId`, `resolveByName` and `AmbiguousNameError` are
  exported. **Breaking:** a caller passing a Name to one of those six methods
  gets a rejection. Pass `instance.instanceId`.
- **Dashboard cards render in place, keyed by instance id** (#128). Every
  `instances` event replaced every card. A press slower than the gap between
  renders (~125 ms) put mousedown and mouseup on different elements, so the
  click never fired, and a button's disabled state was wiped. A card is now
  created once per instance. Its text is rewritten only when it changes, its
  buttons are rebuilt only when the set of offered actions changes, and never
  while an action on it is running. The orphan banner is rebuilt only when the
  set of orphans changes.
- **Errors reach the caller and the page** (#125).
  - **Typed rejections.** `stop`, `start`, `hibernate`, `terminate`,
    `extend`, `signalComplete`, `launch` and `refresh` reject with a
    `SpawnError`. It carries `operation`, `instanceId`, `code` (the AWS code,
    e.g. `UnauthorizedOperation`, when `aws` is true), `httpStatus`,
    `requestId` and `cause`, and keeps the original message.
  - **An action's success stands.** It resolves only when its provider call
    succeeded, and a failed refresh after it no longer turns the success into
    a rejection.
  - **A failed list is never empty.** `refresh()` rejects rather than
    resolving to `[]` for a failed DescribeInstances. `EC2Provider.list` now
    follows `NextToken` instead of reading one page.
  - **`listState` says how current the list is.** The new
    `client.listState` (`loading | ok | error`, last good instances,
    `checkedAtMs`, `error`) tells "couldn't check" apart from "none".
  - **No unhandled rejections.** A monitor tick or post-action refresh that
    fails emits an `{ type: "error" }` event instead.
  - **The Dashboard shows it inline.** A refused action appears on its card
    in plain words with the AWS code (`describeSpawnError`), survives
    re-renders, and is logged. The pressed button reads "stopping…" while the
    call runs. A failed refresh keeps the last cards with a "couldn't check
    your instances" banner, and "no instances" appears only after a list
    actually loaded (before the first, it says "checking instances…").
  - **The orphan banner honours `hidden`.** Its `display: flex` overrode
    the attribute.
  - **Breaking:** errors are `SpawnError` instances. The messages are the
    same, and `instanceof Error` still holds.
- **Launch parity with Go spawn** (#129), pinned by vectors rendered from
  spawn v0.150.0 (`src/aws/testdata/launch-parity.go.json`,
  `scripts/gen-go-fixtures.sh`):
  - **Trainium and Inferentia launch on x86_64.** `archForInstanceType` called
    trn/inf arm64, so `resolveAmi` picked an arm64 image that RunInstances
    refused. The architecture now comes from EC2 `DescribeInstanceTypes`, as
    Go's `resolveArchitecture` does, falling back to the static table, which
    agrees with Go's `DetectArchitecture` on every family that lists. As in Go,
    Neuron types get the AL2023 CPU image; pass `ami` for the Neuron DLAMI.
  - **NVIDIA GPU types get the NVIDIA-driver image.** Go's `DetectGPUInstance`
    families (`isNvidiaGpuInstance`) resolve the DLAMI "Base OSS Nvidia Driver
    GPU AMI (Amazon Linux 2023)" through Go's SSM parameter. Before, they got
    plain AL2023, and `nvidia-smi` saw no GPU. A failed lookup refuses the
    launch instead of falling back to the CPU image. Go's family set misses
    `p6-b200`, `p6e-gb200`, `p5en`, `gr6` and `g6f` (spore-host/spawn#1579),
    and so does spawn-ts until Go's is fixed and the vectors are regenerated.
  - **Hibernation can succeed.** `hibernateOnIdle` or `onComplete:
    "hibernate"` now configures `HibernationOptions` and an encrypted gp3 root
    on the AMI's root device, sized RAM + 10 GiB and never below the AMI's
    snapshot, as Go's `prepareHibernation` and `buildBlockDevices` do. The
    launch is refused before RunInstances when EC2 says the type can't
    hibernate, or can't be asked. `ManagedInstance.hibernationConfigured` is
    read back from EC2.
  - **Stop and hibernate only where EC2 accepts them.** `stop` and `hibernate`
    refuse a one-time Spot instance (`OneTimeSpot`, Go's
    `oneTimeSpotStopError`), an instance that isn't running (`NotRunning`), and
    hibernate on one not launched hibernatable (`NotHibernatable`). The
    Dashboard doesn't offer those buttons, and the terminal's `stop` and
    `hibernate` refuse the same way. `stopBlocker` exposes the check. A Spot
    launch with `hibernateOnIdle` is refused like the other stop-based
    lifecycles.
  - **One launch intent, one instance** (spore-host#673). RunInstances
    carries a `ClientToken`: `LaunchInput.clientToken` when given, else a fresh
    `spawn-ts-<uuid>`. Concurrent `launch()` calls with the same token share
    one request. `newLaunchToken()` mints a token, and
    `isAmbiguousLaunchError()` says whether a retry should keep it. The
    Dashboard's form keeps one token per intent across retries of an
    ambiguous failure, and disables Launch while a launch runs.
  - **New permissions:** `ec2:DescribeInstanceTypes` (every launch, used
    best-effort) and `ssm:GetParameter` on
    `arn:aws:ssm:*::parameter/aws/service/deeplearning/ami/*` (GPU launches).
  - **Breaking:** the Dashboard no longer offers hibernate on an instance not
    launched hibernatable. `client.hibernate` and `client.stop` refuse the
    cases above, which EC2 rejected anyway.
- **`signalComplete` is mock-only** (#128). On a real provider it was an
  unconfirmed terminate or stop presented as a demo button. The Dashboard
  hides it there, and the client throws on any provider that isn't a
  simulation.
- **A `SpawnClient` over EC2 no longer stops, hibernates or terminates
  anything from its monitor loop** (#126). The loop ran spored's lifecycle
  engine in the browser with `isIdle: true` hardcoded and the launch time as
  the last activity, so any open portal tab stopped every spawn-managed
  instance in the region once it was older than its `spawn:idle-timeout`,
  however busy. A Go `spawn launch` without `--ttl` defaults to a 1h idle
  timeout, so a CLI job was stopped an hour after launch. The loop also
  terminated on TTL and cost limit, duplicating spored and the reaper. New
  `ClientOptions.lifecycle`:
  - `"observe"`: refresh, TTL and cost warnings, and progress for the sweeps,
    queues and job arrays this client started. Never a lifecycle action. The
    default for every provider except a `MockProvider`, including substrate.
  - `"simulate"`: the engine runs and acts. The `MockProvider` default, so the
    demo still plays a TTL out. Throws on any other provider.

  `client.lifecycleMode` says which applies. `setProvider` re-derives it, so a
  mock-backed client switched to EC2 becomes a viewer. **Behaviour change:** a
  caller that relied on the loop enforcing TTL, cost or idle on EC2 no longer
  gets that from spawn-ts. spored and the reaper enforce them, as they always
  did.

### Security

- **The hosted demo portal is removed** (`demo/portal`: the Lambda Function URL
  stack, its deploy script, the local Node server and their static UI). It
  launched, terminated and opened SSM sessions in a connected account on behalf
  of callers it did not authenticate, and its static-file handler did not keep
  request paths inside its public directory. A broker that holds an account
  credential needs authenticated callers and a per-instance ownership check, and
  the BYOA demo (`demo/direct`) already covers the same ground in the browser
  with no broker. The `dev:portal` and `build:portal-ui` scripts are gone. The
  `./portal` helpers stay exported, and their docs now state that the caller
  must authenticate the requester and check instance ownership.
- **The BYOA demo's Globus trust guidance is corrected** (`demo/README.md`). The
  role trust now pins `auth.globus.org:sub` with `StringEquals` to a list of
  Globus identity UUIDs, alongside `aud`, as spore-host's `portal-oidc` module
  does. The wildcard `sub` and the suggestion to narrow by `email`,
  `email_verified` or `groups` are removed: anyone can obtain a Globus identity,
  the client-ID is public, and IAM does not expose those claims as condition
  keys for a generic OIDC provider. If you set up a role from the earlier text,
  replace its trust policy.

## [0.8.1] — 2026-10-29

Compatibility with truffle-ts 0.6.0. No public API changes.

### Changed

- **`@spore-host/truffle-ts` now accepts `^0.5.0 || ^0.6.0`** (was `^0.5.0`).
  An app on truffle-ts 0.6 used to get a second copy bundled for the Dashboard's
  instance picker. Development and CI use 0.6.0, and the full suite also passes
  against 0.5.0. The picker shows what each version returns: 0.6 ranks size
  queries closest fit first and matches an exact type (`r8g.2xlarge`) or bare
  family (`g5`) as itself.

### Fixed

- **The Dashboard's instance picker explains a query it can't read.** From
  truffle-ts 0.6, a query made only of unknown words (`zzqx`) throws
  `UnrecognizedQueryError` instead of returning every type. The picker now shows
  the error and its hint on separate rows, in place of any earlier
  matches, and never lists types for it. A parse error such as
  `intel graviton` renders the same way.
- **Picking an unpriced type kept the previous type's `$/hr`**, and that price
  then went with the new type into the launch. Picking a type
  truffle-ts has no price for (`p5e.48xlarge` in both 0.5 and 0.6) now clears
  it. truffle-ts 0.6 no longer estimates prices for types it doesn't know, so
  this can happen more often.

## [0.8.0] — 2026-10-29

Go parity with spawn **v0.150.0**: a real launch now sends Go's release-build
bootstrap pinned to that release, with its signed body and `spored`, and writes
the per-launch config object that spored 0.150.0 reads. MINOR, not PATCH, because
for an existing caller:

- **`launch` refuses specs it used to accept**, before any AWS call: an
  unparseable or non-positive TTL (`"4 h"`, `"-1h"`, `--ttl 0`; these used to
  launch with no TTL at all), a Spot launch whose lifecycle stops the instance
  (EC2 cannot stop a one-time request), user data over 16 KiB, a tag set that
  does not fit in 50 once spored's own tags are counted, an idle CPU threshold
  outside 0-100, and a `spawn-instance-nested-*` profile without a TTL.
- **A launch that fails after the instance exists now terminates it** by
  default. Pass `keepOnError` / `--keep-on-error` to keep it.
- **The nine launch-fixed spored settings are no longer tags** (the webhooks,
  `notify*`, `activeProcesses`, `activePorts`, `idleCpuPercent`). They are in the
  launch config object (`spawn:config`), so `list()`/`get()` of a real instance
  no longer report them. Instances run spored 0.150.0, which reads them only
  from the object.

### Changed

- **Real launches write the launch config object and install spored 0.150.0**
  (#110; Go spawn#1359). spored from v0.150.0 reads the launch-fixed settings
  only from a per-launch object named by `spawn:config=<sha256>`, and ignores
  them as tags. spawn-ts writes nine of them: the spot webhook URL, correlation
  and timeout, `notifyUrl`/`notifyPlatform`/`notifyCommand`, `activeProcesses`,
  `activePorts` and `idleCpuPercent`. On a real launch these leave the tags, go
  into the object (Go's canonical bytes, so the same sha256), and the object is
  **seeded into spored's cache by the user data**. spored uses it only if it
  hashes to the instance's tag. A browser therefore never writes to the staging
  bucket, so the bucket needs no CORS and the caller's instance profile needs no
  new grant. A launch that sets none of them has no object and no tag.
  `SPAWN_BOOTSTRAP_VERSION` moves to 0.150.0 in the same change, because the
  pin and the object only work together. A `list()`/`get()` of a real instance
  no longer shows those nine settings, since they are not tags; the instance
  `launch()` returns still does. The pinned body is the published v0.150.0
  body, sha256 `925521a3…fc30`.

- **The 50-tag check keeps a slot free for each tag spored writes once
  running** (Go spawn#1355). A tag write past AWS's 50 fails whole, so a launch
  that used every slot left spored unable to write its heartbeat,
  `spawn:spored-version`, `spawn:logged-in-count`, its cost footprint
  (`spawn:cost-footprint`, one tag since spawn#1428) and, with DNS, its
  `spawn:dns-status`/`spawn:dns-error`. `checkTagLimit` now counts them (a
  launch with DNS keeps 6 slots) and the refusal names them. A sweep's
  parameter budget leaves them free too, and now counts the launch config
  object as the one tag it is rather than its nine settings, so a sweep with
  hook settings tags more parameters than before. The list is Go's
  `postLaunchInstanceTags`, pinned by a fixture rendered from the published
  spawn. The refusal no longer offers `--idle-cpu` as droppable, since it is in
  the object and adds no tag.

- **A real launch now sends Go spawn's release-build bootstrap, pinned to spawn
  v0.150.0** (#108, #110; Go spawn#1274, spawn#1412). The user data used to be a
  hand-written copy of an August Go bootstrap: it installed the unversioned
  latest `spored` (so the spored on a spawn-ts instance changed under it with
  every Go release), skipped signature verification unless a key was passed,
  had no recovery when the install failed, and had drifted from Go in a dozen
  other ways (no SELinux relabel, no curl retry for EL8, no Spot-replacement
  check, the session timeout written inline). It is now the stub a Go v0.150.0
  release build sends: it fetches that release's published bootstrap body,
  refuses it unless its sha256 is the pinned one and its signature verifies
  against the spore.host key, and runs it; the body installs `spored` from
  `spawn/versions/0.150.0/`, and any exit before `spored` is running
  terminates the instance (`spawn_fatal_retire`), because nothing would
  enforce its TTL. `src/aws/userdata.test.ts` requires the script to be
  byte-identical to Go's for the same inputs; the fixtures come from the
  published module via `scripts/gen-go-fixtures.sh`.
  - The pin and the launch config object (entry above) move together: spored
    from v0.150.0 ignores those settings as tags, and an older spored ignores
    the object. The pin was 0.149.0 on `main` until the object landed (#111,
    #112); no release shipped it. The versioned path is permanent, unlike the
    unversioned latest.
  - User data is gzip + base64, as Go sends it (1.8 KB for a bare launch).
  - `EC2ProviderOptions.sporedSigningPublicKey` is now an override for a key
    rotation. Absent means the spore.host key, not "checksum only": signature
    verification is no longer optional, exactly as in a Go release build.
  - The local username is held to Go's `ValidateUsername` and refused before
    any AWS call. It was interpolated into the script unquoted.
  - `plugins.json` is written with Go's `json.Marshal` bytes (sorted config
    keys, `<>&` escaped), via a new `core/gojson.ts`.
- **A Spot launch is tagged `spawn:spot-request-type=one-time`** (Go #922), which
  Go's `spawn stop`/`status`, the dashboard and the reaper read.

- **vitest 5** (from 4.1): `vitest` and `@vitest/coverage-v8` moved together
  to ^5.0.5. Dependabot had proposed them as separate PRs (#97, #98), and each failed
  `npm ci`, because the coverage plugin must match vitest's exact version. A
  Dependabot `vitest` group now keeps `vitest` and `@vitest/*` in one PR,
  majors included.

- Dependabot no longer proposes **TypeScript major** upgrades. The 7.0.2 bump
  (#80) failed `typecheck`, `test` and `build`, so it sat open and red rather than
  landing — TypeScript 7 needs a deliberate migration, not a version bump. The
  toolchain is capped at 5.x until that happens, so CI stops being red on an
  upgrade nobody scheduled.
- **`LIB_VERSION` is exported from the package root** (#70). It is stamped into
  `spawn:version` on every launch, but was readable only from the tag on an
  already-launched instance — so a consumer could not report which library version
  it was running until after it had launched something.
- `repository.url` is `git+https://…`, the form npm was silently normalising it to
  on every publish (so published metadata no longer differs from the repo's).

### Fixed
- **The published package now includes `NOTICE`**, as Apache-2.0 §4(d)
  requires. npm always packs LICENSE and README but NOTICE only when `"files"`
  names it, so every release through 0.7.0 shipped without it (same fix as
  truffle-ts#87 and lagotto-ts). A test in `src/ci-hygiene.test.ts` keeps it in.
- **A launch that fails after the instance was created now terminates it**,
  unless `keepOnError` / `--keep-on-error` (Go spawn#1298). `SpawnClient.launch`
  rejected (a listener threw, the follow-up list failed) while the instance kept
  billing, and the caller had been told the launch failed. The error now says
  whether the instance was terminated, kept, or could not be terminated.
- **An unparseable lifetime is refused instead of dropped** (Go spawn#990).
  `SpawnClient.launch({ ttl: "1d" })`, `"4 h"` or `"-1h"` became a launch with
  no TTL at all, the one bound enforced from outside the instance. Launch
  durations now use a port of Go's `pkg/ttl` parser (`1d` works, signed and
  unit-less values are refused, with Go's reasons); `--ttl 0` and negative
  `--ttl=` values are refused by the CLI too. Tag values are still read with
  the stricter `time.ParseDuration` grammar.
- **Refusals before any AWS call, as Go's `Client.Launch` makes them:** user
  data over EC2's 16 KiB limit (Go spawn#1063); an instance profile named
  `spawn-instance-nested-*` (by name or ARN) without a TTL, since it can launch
  more instances (Go spawn#1375); and a tag set over AWS's 50-tag limit
  (Go spawn#1336; sweep parameters are still budgeted to fit, not refused).
- **An idle CPU threshold outside 0-100 is refused** (Go `validateIdleCPU`,
  #1308): spored ignores one, so it was a setting that did nothing.
- **A Spot launch whose lifecycle stops the instance is refused** (an idle
  timeout, or on-complete stop/hibernate; Go spawn#922/#1330). spawn-ts makes
  one-time Spot requests, which EC2 cannot stop: spored's stop failed and was
  retried with backoff while the instance kept billing, until its TTL or, with
  only an idle timeout, indefinitely. Go makes such a request persistent; that
  needs the request cancelled on every terminate, so spawn-ts refuses, as Go's
  detached sweep does.
- **A pin's version comment can no longer silently misstate what CI runs.**
  `src/ci-hygiene.test.ts` required only that *some* `# vN` comment be present,
  never that it was true. A wrong label is worse than a missing one: it makes a
  major-version jump read as a routine same-line bump. Not hypothetical —
  Dependabot bumped nf-spawn's `checkout` pin to a **v7.0.1** SHA while leaving the
  comment reading `# v6`, and the identical pattern passed it. Two complementary
  halves now, because neither alone suffices: the test requires an exact `vX.Y.Z`
  (offline, hermetic — catches vague labels), and a new `scripts/verify-pins.sh`
  resolves each SHA against the tag its comment claims and fails if they disagree
  (needs the network, so it runs as its own CI step — catches exact-but-false
  labels the offline half cannot see). This repo's pins were already exact and
  true, so nothing needed relabelling; the gate is what changed.

### Security
- **Every GitHub Actions ref is now pinned to a commit SHA, with Dependabot to
  bump the pins** ([#72](https://github.com/spore-host/spawn-ts/issues/72)). All 17
  `uses:` refs were floating tags (`@v4`, `@v5`, `@v3`), and a tag is mutable —
  `@v4` means "whatever `v4` points at when the job runs." `actions/checkout@v6`
  genuinely moved (`df4cb1c` → `d23441a`) with no signal to consumers, so this is
  not hypothetical.
  - It matters most in `publish.yml`, which uses **npm Trusted Publishing**:
    `id-token: write` + OIDC authorizes publishing `@spore-host/spawn-ts`, so
    whatever runs in that job can publish as us — and unlike a leaked `NPM_TOKEN`
    there is nothing to rotate afterward. Nothing in this repo sat between an
    upstream tag being repointed and code executing with that authority.
    `pages.yml` and `live-smoke.yml` also hold `id-token: write`, and live-smoke
    assumes an AWS role.
  - A SHA alone would trade a mutable-tag hole for a staleness one — pins never
    move, including past a security fix — so a new `.github/dependabot.yml` bumps
    them weekly with a 7-day cooldown (a freshly published tag is exactly when a
    compromised one is still unnoticed) and covers `npm` dependencies too. Its
    group pattern is `*`, not `actions/*`: `aws-actions/configure-aws-credentials`
    would otherwise fall outside the group and be silently skipped.
  - `src/ci-hygiene.test.ts` makes both halves regressions rather than
    conventions — reverting a pin or dropping the Dependabot entry now fails
    `npm test`. `yaml` becomes a dev dependency for it; `"files": ["dist"]` and
    the `tsconfig.build.json` test exclusion keep it out of the published package.
  No runtime change — CI wiring and tests only.

### Added
- **`npm run check:imports`** (#70) — imports every code subpath from the built
  `dist/` under plain Node, because the existing `check:exports` proves a file
  *exists* and existence is weaker than importability. `./terminal` shipped in both
  0.6.0 and 0.7.0 present-but-unimportable, and the guard reported "all 19 targets
  present" for a subpath no non-bundler consumer could load. Found by installing the
  published 0.7.0 tarball and importing all nine subpaths — not by any check in the
  repo, which is the point.
  - Bundler-only subpaths are **declared with a reason** rather than skipped, and
    the check fails in *both* directions: an undeclared subpath that stops importing,
    and a declared one that starts working (a stale restriction still documented to
    consumers is its own bug). Both were verified to fail.
  - `./terminal` is declared bundler-only. The reason is mostly upstream:
    `@xterm/xterm` publishes no `exports` field, so Node resolves its CJS `main` and
    ignores the ESM `module` build, and the two disagree on shape — `xterm.mjs` has
    no default export while Node's CJS view exposes `Terminal` only under `default`,
    so no single import form satisfies both. Dropping the module's xterm CSS import
    was tried and reverted: it breaks styling for every current (bundled) consumer
    while the CJS problem keeps the subpath bundler-only regardless.
- **A README entry-point table** — all ten subpaths, what each holds, and which work
  under plain Node, with `./ssm` named as the xterm-free alternative to `./terminal`.
  The README also still advertised the pre-library `"spawn-ts"` import name.

## [0.7.0] — 2026-08-01

The Go-parity audit ([#57](https://github.com/spore-host/spawn-ts/issues/57)),
plus browser-native data movement. Six per-command gaps were filed and closed;
**two of the six were cost-safety bugs rather than missing features** (#54, #55),
which is what a per-command judgement surfaces and a line-count comparison never
would. MINOR, not PATCH: `launch` now *refuses* a spec it previously accepted
(#51), and the unbounded-launch guard changed which options satisfy it (#55).

### Added
- **`--min-viable` for job arrays** (#52) — a threshold on the *set*, which is a
  different thing from `onFailure`. `onFailure` decides whether to keep
  *launching*; `stop` leaves the members that already came up **running**, so a
  100-member array that reaches 2-of-100 is two instances billing indefinitely for
  a job that cannot be done. `--min-viable N` states the count below which the
  whole array is pointless, and spawn-ts then does what Go's `cohort.Reconciler`
  does for the stated reason *"Drain surviving instances so nothing idles and
  bills"*:
  - **Fast-fail** — the moment the threshold becomes unreachable, the unstarted
    members are skipped rather than launched. Without this, an array with
    `--min-viable 50` that lost 51 members would still launch the other 49.
  - **Drain** — `JobArray.enforceViability()` terminates the survivors, and
    `SpawnClient.pumpFanOuts` calls it on every tick, so the wind-down needs no
    caller action. It emits an `action`/`terminate` event with `rule: "min-viable"`;
    a survivor that could *not* be terminated emits a **warning** instead of being
    swallowed, because that is exactly the case where money keeps being spent.
    Each survivor is reported exactly once, including when two pumps overlap
    (`startJobArray` kicks one without awaiting it) — one instance, one event, not
    two that read as two instances wound down. A *failed* terminate stays
    retryable.
  - The gate is a **monotone latch** (skipping raises the lost count, which keeps
    it non-viable), and `nonViable: false` means "not yet ruled out" — never
    "confirmed viable". `completed` counts toward viability, or a fully successful
    array would turn non-viable as it drained.
  - The value is **clamped** to `[1, size]` as Go clamps it, since `--min-viable
    200` on a 100-member array is an obviously-intended "all of them". A
    *malformed* value is rejected by the CLI rather than clamped: `Number("hlaf")`
    would land on the no-op `1` and silently disable the guard.
  - `FanOutSummary` gains `minViable`/`viableCandidates`/`nonViable`/
    `missingIndexes`. The last is the sparse-index view Go's `missingIndexes`
    provides: "97 of 100 running" hides *which* three slices have no worker, and a
    terminated member's index counts as missing too.
  - The **dashboard card** states the threshold, and when the array goes
    non-viable it says so in red with what follows ("survivors are being
    terminated") and its state chip reads **non-viable** rather than the green
    `done`. Without that a user watches running members disappear with no reason
    given, and an array that was torn down looks like one that succeeded.
    `minviable.harness.html` reaches that state — it needs capacity failures, which
    no control in the UI can produce, so it is the state most likely to be left
    broken.
  - Lives in `FanOut` (report) + `JobArray` (enforce) because `FanOut` owns no
    lifecycle authority — every other state change it makes is a launch, and a
    shared engine that silently terminated instances would surprise the sweep and
    queue callers.
- **MPI declaration tags for arrays** (#52) — `--mpi` and
  `--mpi-processes-per-node N` stamp `spawn:mpi-enabled` /
  `spawn:mpi-processes-per-node` on every member, decoded onto
  `ManagedInstance.mpi` and shown in `spawn status`, so a spawn-ts-launched array
  is *recognisable* as an MPI job by the Go CLI and the portal.
  This is the tag half **only**, and that boundary is deliberate rather than
  unfinished: Go's `pkg/mpicohort` is a self-declared spike whose header states the
  unresolved problem — cohort's `Placement` is per-entity while a placement group
  and an EFA fabric are *collective* constraints. Porting a spike would commit
  spawn-ts to a shape Go is still deciding. EFA validation must run in the launch
  region (blocked on truffle-ts#33) and `--auto-placement-group` creates a real AWS
  resource. Absence stays absence: no `mpi-enabled=false` is ever written and
  `status` never prints "mpi: no".
- **`docs/execution-shapes.md`** — the three shapes (single node / job array /
  MPI), what `--min-viable` guarantees, sparse indexes, and an explicit out-of-reach
  table for `logs`/`collect`/`retry --failed` quoting Go's own reason (a local
  launch record under `~/.config/spore/arrays/` that "must run from the machine
  that launched the array").
- **Browser-native Globus Transfer** (#53, new `./transfer` subpath) — data
  movement in and out of launched instances with no local machine and nothing
  installed. Globus **Transfer** is not Globus Connect **Personal**: it moves data
  between *managed* collections (an HPC DTN, an S3 collection) over REST, and every
  endpoint is CORS-enabled. `transferClient()` covers `endpoint_search`,
  `submit_transfer`, `task`/`task_list`, cancel, and an `awaitTask` polling loop —
  all over an injected `fetch`, so it is unit-tested with no credentials.
  - `submitTransfer` fetches a `submission_id` first: that is Globus's idempotency
    mechanism, and skipping it lets a network retry move the data twice.
  - An empty item list is refused — Globus would accept it and return a task that
    succeeds having moved nothing, which reads as a silent failure.
  - `GlobusTransferError` carries Globus's own `code`, and `needsConsent`
    separates a fixable missing consent from a flat permission denial (both 403).
  - `INACTIVE` is not terminal, and `niceStatus` is surfaced so a stuck task says
    *why*.
- **The Globus Transfer scope, opt-in** — `GlobusConfig.requestTransfer` adds
  `TRANSFER_SCOPE` and `completeLogin` returns `GlobusTokens.transferToken` from
  the *same* sign-in (Globus issues one token per resource server). Deliberately
  **not** in `DEFAULT_SCOPE`: that would show every signing-in user a consent
  screen about managing their transfers and reading their files, including users
  who only want to see their instances. An absent `transferToken` is a normal
  outcome, not an error.
- **Plugin detection and launch-time declaration** (#53). Two columns, not one:
  the browser can **declare 7 of 12** plugins at launch and **detect all 12**.
  - `parsePluginTag` / `detectPlugins` / `instancePlugins` decode the
    `spore:plugin:<name>` provenance tag. An absent or unparseable tag reads as
    "unknown", never "not installed"; `verify=none` stays distinct from a missing
    `verify=`; unknown `key=value` pairs are preserved rather than dropped.
    Go's `"(none)"` digest placeholder is normalised away.
  - `LaunchSpec.plugins` writes `/etc/spawn/plugins.json` in user-data, which
    spored reads at startup — byte-compatible with Go's `plugin.Declaration`.
    Written *before* spored starts, unlike the Go bootstrap, which appends it
    after `systemctl start spored`; spored reads the file once at startup, so that
    ordering is a race.
  - `canDeclareAtLaunch` / `validateDeclarations` refuse the other five **with
    distinct reasons**. Four need a locally-minted secret pushed to the instance
    and would park at `StatusWaitingForPush` — a limitation of Go's own async path
    (`pkg/pluginruntime/runtime.go:62`), not a browser gap. `spore-sync`'s local
    half is mutagen on the developer's machine and stays the CLI's job.
    Rejections are returned, not thrown, so a caller can launch with what works
    and still say what was dropped.
  - See `docs/data-movement.md`.
- **The four tag-derived `status` notices** (#56), as pure `src/core/notices.ts`
  returning structured `{ kind, level, text, detail }` so the CLI, dashboard and
  portal render one source three ways. `spawn status` previously answered "what did
  you configure" and nothing else. The headline gap: spored writes
  `spawn:dns-status` + `spawn:dns-error` when registration fails, specifically so
  the failure isn't buried in the instance's journal (spawn#435) — and nothing read
  them, so a portal user got an FQDN that never resolved and no explanation, while
  the diagnostic sat in a tag `DescribeInstances` had already returned.
  - `lifecycleProtection()` — who enforces the deadline, when it falls, and the
    worst-case *compute* cost to it. The counterpart to `accumulatedCost()`, which
    reports only what's been spent; the ceiling is the number that says whether to
    worry.
  - `dnsNotice()` — the failure, with spored's own recorded reason.
  - `sporedUpgrade()` + `compareSemver()` — a port of `libs/update`'s comparison,
    so the two tools never disagree about whether an upgrade exists.
  - `elasticIpNotice()` — an EIP on a *stopped* instance keeps billing (~$3.60/mo)
    precisely because nothing is using it, which is exactly when the user believes
    they've stopped paying.
  - Absence is never smoothed into reassurance: no `dns-status` tag does not mean
    "registered", and no supplied latest version does not mean "up to date".

### Changed
- **`launch` now refuses a spec whose identity can't be resolved** (#51) —
  `buildLaunchTags` takes an optional `LaunchIdentity` and stamps the base-identity
  block Go writes (root, created-by, version, account-id, account-base36,
  **iam-user**, account-name, plus `os` and `local-username`). This was the audit's
  load-bearing find: a spawn-ts launch was visible in `spawn list` yet invisible
  **and unterminatable** in the portal, which filters its list, lookup and terminate
  on `spawn:iam-user` (the last 403s on a mismatch) while `spawn list` filters on
  `spawn:managed` alone. The divergence therefore surfaced only when someone tried
  to clean up — by which time the instance had been billing the whole time.
  - Identity arrives as **data**, so the tag builder stays pure; `EC2Provider`
    resolves it once via `GetCallerIdentity` and caches it, or takes it from the
    caller (the federated BYOA path already has the ARN and account id back from
    `AssumeRoleWithWebIdentity`).
  - Refusing to launch is deliberate, including for the 200-with-empty-fields case
    a bare try/catch would sail past: omitting the tag and launching anyway produces
    an orphaned billable instance nobody can terminate from the portal — strictly
    worse than a failed launch.
  - `local-username` is resolved once and used for **both** the tag and user-data.
    They must agree or `spawn connect` SSHes to a user that doesn't exist, so a
    custom username with no tag silently sent it to `ec2-user`.
  - Also stamps `spawn:active-ports`.

### Fixed
- **The unbounded-launch guard was inverted** (#55) — it accepted the weakest of
  the three bounds and refused a stronger one:

  | bound | Go accepts | spawn-ts accepted |
  |---|---|---|
  | `--ttl` | yes | yes |
  | `--idle-timeout` | **yes** | **no** |
  | `--cost-limit` | no | **yes** |

  `costLimit` is a **soft** limit — spored polls accumulated compute-seconds
  against `spawn:cost-limit`, so if spored never starts (failed bootstrap, wrong
  instance profile, crash-loop) nothing enforces it. Only the TTL is enforced from
  *outside* the box, by the ttl-reaper Lambda reading `spawn:ttl-deadline` without
  the instance's cooperation. Worse, `findOrphans` skips any instance whose deadline
  is 0, so a cost-limit-only instance was invisible to orphan detection too: the
  guard was waving through exactly the launches nothing downstream can catch, and
  saying nothing while it did. New pure `src/core/bounds.ts` holds one predicate
  carrying the enforcement distinction (external vs on-instance) that was the
  missing type. `idleTimeout` now counts; `costLimit` alone still permits the launch
  — refusing it would be a new, harsher divergence from Go — but warns, naming the
  consequence and the orphan-detection blind spot. Both launch paths share it.
- **`extend` could hand back a deadline in the past** (#54). It added the duration
  to the existing deadline with no floor, so extending an instance already overdue
  produced a deadline still behind `now` — reported as success, then reaped on the
  ttl-reaper's next pass. It failed precisely when it mattered most: the instance
  you are trying to rescue is by definition the overdue one. As with #55 the bug
  existed **twice** — `SpawnClient.extend` and the CLI's `extend` each had their own
  copy of the arithmetic and the same three defects — so the fix is one shared pure
  `computeExtension`, placed next to `ttlDeadline`, the rule it has to agree with.
  - **The floor**: `max(old + by, now + by)`. The two rules compose — a live
    instance still gets `old + by`, so stop/start still buys nothing; only an
    overdue one is pulled forward. Both paths say when the floor engaged, because
    the user asked for one deadline and got another.
  - **Both TTL tags**: `spawn:ttl` is recomputed from the launch anchor alongside
    `spawn:ttl-deadline`. Two TTL tags that disagree are a trap for whichever
    enforcer reads the stale one. With no usable anchor the tag is omitted rather
    than guessed.
  - Nudges spored to reload rather than waiting for its next poll.
- **Expired federated credentials in the direct demo** (#50) — Globus→STS sessions
  are capped at 1 hour, and a tab left open past that failed at the next action with
  a raw `Request has expired`, which says nothing about what to do. The expiration
  was already on `AwsCreds`; nothing read it. The demo now mirrors the portal's
  `SessionController` shape (two surfaces shouldn't invent two models): a session
  clock, an amber warning 5 minutes out so an in-flight launch isn't started against
  lapsing creds, and at expiry a red banner offering re-sign-in with launch/terminal
  disabled, the monitor loop stopped and any SSM terminal torn down. Checked at the
  moment of each click, not only on the timer — a laptop asleep past the deadline
  doesn't fire timeouts on schedule. The loop stops with a note that the instance
  still self-terminates on its TTL, which is the reassuring part: spored owns the
  deadline, not the tab.
- **Two stale claims in `docs/integration.md`** (#58) that changed which features
  read as portable. The "live AWS data needs credentials a browser can't safely hold
  and hits CORS" paragraph was false on both counts — `ec2` / `api.pricing` /
  `servicequotas` each return `access-control-allow-origin: *` when preflighted from
  `Origin: https://spore.host`, and `credsFromIdToken` already puts short-lived STS
  credentials in the tab. `BundledFinder` stays the default for cost and latency,
  which is the real reason. And "wire-compatible" read as complete when Go stamps 55
  launch tags to spawn-ts's 33; the gap is now named in the same tier language as
  the rest of the section.
- **The SSM session tests no longer race a fixed sleep** (#61). Four assertions
  waited `setTimeout(r, 5)` for an async chain — WebCrypto digests, then
  `markReady`'s un-awaited `flushPending` — whose duration is a property of the
  machine, not of the code. 5 ms was enough idle and not enough alongside 29 other
  test files in parallel CI workers. Each now waits on the condition it is actually
  about (`ready`, a flushed `Output` frame, `onClose` having fired) via a shared
  `waitFor(pred, describe)` poll with a 2 s ceiling, so the test's *duration* tracks
  the machine while its *verdict* tracks only correctness. This mattered more than
  an ordinary flake because the flakiest assertion is the one covering **input
  being queued rather than dropped** — the terminal's core correctness property, and
  a test everyone learns to re-run is exactly how a real regression in the flush
  path gets waved through. Verified by slowing the flush path to 25 ms: the old
  sleeps fail, the waits pass; and by four mutations of `session.ts`, each still
  caught.

## [0.6.1] — 2026-07-25

Documented retroactively: 0.6.0 and 0.6.1 were published to npm without CHANGELOG
sections, and 0.6.0 was never tagged. `docs/releasing.md` now makes that
impossible to repeat.

### Fixed
- **The Dashboard CSS is shipped in the package** (#49). `dashboard.css` was not
  emitted into `dist/`, so `@spore-host/spawn-ts/ui/style.css` 404'd for every
  consumer and the portal rendered an unstyled dashboard. Added
  `scripts/copy-css.mjs` to the library build.

## [0.6.0] — 2026-07-25

First release as a **published library**. Documented retroactively (see 0.6.1).

### Changed
- **BREAKING: library-ized as `@spore-host/spawn-ts`** (#48) — scoped package name,
  `private` dropped, and subpath `exports` for `.` `./auth` `./ssm` `./terminal`
  `./quotas` `./dns` `./portal` `./ui`. `demo/lib/*` was promoted to `src/` (via
  `git mv`, so history follows), making the library the primary artifact and the demo
  a consumer of it. Mirrors truffle-ts's layout deliberately.
- **`@spore-host/truffle-ts` is now an npm dependency** (`^0.4.0`) instead of a git
  URL (#28). The three CI/Pages `git@github`→HTTPS rewrite steps are removed —
  `npm ci` resolves it from the registry like any other package.

### Added
- **npm Trusted Publishing** — `publish.yml` publishes on a `v*` tag, authorized by
  GitHub OIDC scoped to this repo + workflow. No `NPM_TOKEN` exists, so there is
  nothing to rotate or leak; provenance is attached automatically. The workflow
  asserts the tag matches `package.json` and that every declared subpath emitted its
  `.d.ts`.
- **Cross-account launch for the live smoke test** (#38) — the real-aws tier can
  now role-chain from the OIDC identity-anchor account into a separate compute
  account, so the ephemeral instance launches there rather than in the anchor
  account. Set `LIVE_SMOKE_LAUNCH_ROLE_ARN` to a launch role in the compute
  account (trusting the anchor role) and the workflow hops into it after OIDC;
  leave it unset for a single-account launch. This is the control-plane/
  compute-plane split — a small-scale rehearsal of the bring-your-own-account
  model. See `docs/live-smoke.md`.
- **No-paste BYOA sign-in via Globus Auth** (#46, #47) — authorization-code + PKCE
  to an OIDC→STS exchange, so a user reaches their own account without pasting an
  access key. Plus a web SSM terminal for both demos (#44) — no SSH, no proxy — and
  a quotas panel and Globus IdP picker.
- **Both BYOA demos** (#42) — `demo/direct` (credentials in the tab) and the portal
  demo (federated session).

### Fixed
- **`spawn:dns-name` is emitted so spored registers DNS** (#45, spawn#435).

## [0.5.0] — 2026-07-22

### Added
- **Live smoke test** (`workflow_dispatch`, #27) — a manual regression guard for
  the self-termination guarantee (which silently regressed once, #19). Two tiers:
  a **substrate** tier (default, zero-credential) that boots the emulator and runs
  the `EC2Provider` integration tests with `SUBSTRATE_REQUIRED=1` so a failed-boot
  can't masquerade as green; and an opt-in **real-aws** tier that launches one
  t4g.nano via GitHub OIDC (no stored keys), observes spored self-terminate on
  its TTL, and leak-checks. Never runs on push/PR. See `docs/live-smoke.md`.
- **Optional spored signature verification** (#26) — an `EC2Provider`
  `sporedSigningPublicKey` (PEM) makes the bootstrap verify the downloaded
  `spored`'s detached signature (`openssl`, fail-closed) against a launcher-held
  key before install, proving authenticity — not just the SHA256 checksum
  (integrity). Ports the Go bootstrap's `SPORED_SIG_VERIFY` path. Default stays
  checksum-only, matching the Go tool when no key is compiled in.
- **Lifecycle-hook tags** (#25) — emit the `spawn:*` tags for daemon-enforced
  hooks so an instance spawn-ts launches is honored by a real spored (spawn-ts,
  a browser launcher, can't run them itself): `pre-stop` (+timeout),
  `spot-webhook-url`/`webhook-correlation`/`webhook-timeout`, `notify-url`/
  `notify-platform`/`notify-command`, and `active-processes`. New `LifecycleHooks`
  on `LaunchSpec`/`LaunchInput`, `buildHookTags`/`decodeHookTags`, decoded onto
  `ManagedInstance.hooks` and shown in `spawn status`. CLI `launch` flags + the
  dashboard exposes pre-stop and notify. Docs state these run **on the instance**.
- **`--on-idle stop|hibernate`** — the modern spelling of `--hibernate-on-idle`
  (rejects `terminate` with a pointer to `--on-complete`); both map to the same
  `spawn:hibernate-on-idle` tag.

### Changed
- `spawn:hibernate-on-idle` is now emitted **only when true** (matches the Go
  tool; an absent tag means the default idle action, stop). Decode is unchanged.

## [0.4.0] — 2026-07-21

### Added
- **Job arrays** (#24) — `spawn array <name> --count N` launches N identical,
  indexed instances from one base config, tagged with the wire-compatible
  `spawn:job-array-*` contract (so `spawn list --job-array-id` sees them and the
  instance's spored surfaces `JOB_ARRAY_INDEX`). A peer of sweeps/queue built on
  the shared `FanOut` engine (`src/core/jobarray.ts`); `SpawnClient.startJobArray`
  emits `jobarray` progress events reusing the dashboard card. Membership decodes
  onto `ManagedInstance.jobArray` and shows in `spawn status`. Scope: launch /
  status (via `list`) / cancel (via `terminate`); `retry --failed` and `logs`/
  `collect` are out (need a persisted record or node access) — follow-ups.
- **Orphan / zombie reaper** (#23) — a lifecycle safety-net for the #19 failure
  mode (spored died/never installed, so an instance never self-terminated).
  `findOrphans` (`src/core/orphans.ts`, reusing the exported `ttlDeadline`) flags
  managed, live instances past their TTL deadline + a 10-min grace;
  `SpawnClient.findOrphans` / `reapOrphans` surface + terminate them. Exposed as
  the CLI `orphans [--reap] [-y]` command and a dashboard warning banner with a
  one-click reap. Pure detection; reaping is always confirmed.
- **Session timeout** (idle-SSH-shell auto-logout, #22) — `--session-timeout` /
  `LaunchInput.sessionTimeout` writes `spawn:session-timeout` and injects an sshd
  `ClientAlive` config + a `readonly TMOUT` in the bootstrap (`src/aws/userdata.ts`),
  mirroring the Go tool. Disconnects idle SSH login sessions; distinct from the
  idle-*instance* lifecycle (which stops/terminates the box). Exposed in the CLI
  `launch` flags and the dashboard launch form.

## [0.3.0] — 2026-07-21

### Fixed
- **spored now self-terminates on TTL** (spawn-ts#19, closes #2). The systemd
  unit invoked `spored run` — an unknown subcommand — so spored exited non-zero
  and the unit crash-looped, never enforcing the TTL. The daemon is the bare
  `spored` invocation; the unit is now byte-for-byte the Go bootstrap's
  (`Type=simple`, `Environment=SPORE_DNS_SIGV4=1`, `ExecStart=/usr/local/bin/spored`,
  `Restart=on-failure`, journal output). Validated on real AWS: a t4g.nano with a
  5-min TTL self-terminated ~35s after its deadline, unattended, leak-checked clean.
- **Real-AWS bootstrap now installs spored** (spawn-ts#17, blocks #2). The
  user-data fetched a GitHub-release URL that 404s and was hardcoded to amd64, so
  spored never installed on a real instance — the self-termination guarantee was
  silently broken on real AWS (invisible because substrate doesn't run
  user-data). `buildLinuxBootstrap` now mirrors the Go tool: detect arch
  (amd64/arm64), read region from IMDS, download `spored-linux-<arch>` from the
  regional S3 bucket (`spawn-binaries-<region>`) with a us-east-1 fallback and
  prefixed/legacy paths, verify the SHA256, and install atomically.
- **EC2Provider attaches an IAM instance profile** (`iamInstanceProfile` option),
  required for spored's self-lifecycle calls (`DescribeTags` + `TerminateInstances`
  on `spawn:managed=true`) — without it a real instance could never self-terminate.
- **EC2Provider resolves an AMI** via `DescribeImages` (latest AL2023 for the
  instance's architecture) when none is supplied, so a real launch needs no
  hardcoded AMI id. Added `archForInstanceType`.

### Added
- **Real-AWS launch validated end-to-end** (#2): a t4g.nano in us-east-1
  (`spored-instance-profile`, resolved arm64 AL2023 AMI) launched, reached
  `running`, and **self-terminated on its TTL via spored** — unattended, ~35s
  past the deadline, leak-checked clean. The full self-termination guarantee is
  proven on real AWS, not just substrate.
- **Truffle instance picker** in the launch form — a natural-language query box
  ("h100 efa", "cheapest graviton 32gb") backed by
  [`@spore-host/truffle-ts`](https://github.com/spore-host/truffle-ts) resolves
  to matching EC2 instance types (offline, no AWS); picking one auto-fills the
  instance-type field and its estimated $/hr. truffle-ts is a git dependency;
  CI/Pages rewrite `git@github`→HTTPS so `npm ci` clones it. spawn-ts owns the
  picker UI — truffle-ts only supplies data + logic.
- Bumped `@spore-host/truffle-ts` to `v0.2.0`, so the picker also accepts
  **glob/regex patterns** (`m7i*`, `c[6-8]i.large`) alongside natural-language
  queries.
- Bumped `@spore-host/truffle-ts` to `v0.3.0`, whose bundled catalog is now
  **real AWS data** ("as of 2026-07") — the picker shows accurate specs and the
  auto-filled $/hr reflects current on-demand pricing (e.g. `p5.48xlarge`
  $55.04/hr).

## [0.2.0] — 2026-07-20

### Added
- **Batch job queues** (`spawn queue`, issue #5) — launch a DAG of jobs, one
  instance per job, as dependencies complete and capacity allows. Built on the
  sweep's fan-out engine, now extended with generic **dependency gating**
  (`dependsOn`), **launch retries** (`maxAttempts` + `retryDelayMs`), and an
  **on-failure policy** (`stop` halts the queue; `continue` keeps launching
  independent jobs; a failed job always skips its dependents). The core
  (`src/core/queue.ts`) ports `pkg/queue` — config validation, Kahn's-algorithm
  topological ordering with cycle detection, and the retry model — and loads an
  existing Go `simple-queue.json` / `ml-pipeline-queue.json` unchanged. Each
  job's instance carries the queue as `spawn:sweep-*` tags with the command +
  env as `spawn:param:*`. Wired into the terminal (`spawn queue '<json>'`) and
  the dashboard (a config editor + progress cards showing blocked/skipped jobs).
  The Go tool's on-box sequential runner and S3/Lambda result collection are out
  of scope for the browser. See [docs/queues.md](docs/queues.md).
- **Parameter sweeps** (`spawn sweep`, issue #4) — fan a parameter grid out into
  many instances. A pure, testable core (`src/core/params.ts`, `sweep.ts`)
  expands a spec (`params` list and/or cartesian `grid`, with `defaults`) into
  members, then launches them over the existing `SpawnClient` via a new reusable
  fan-out engine (`src/core/fanout.ts`) that honors a concurrency cap and an
  inter-launch delay — a port of the Go tool's rolling queue. Each instance is
  tagged with the wire-compatible `spawn:sweep-*` / `spawn:param:*` contract
  (`tags.ts`), so a sweep launched here is visible to the Go `spawn list` and
  vice-versa. Wired into the terminal (`spawn sweep --grid "lr=0.1,0.2 bs=32,64"`
  or an inline JSON spec) and the dashboard (a grid form + live progress cards),
  with sweep membership surfaced in `spawn status`. The fan-out abstraction is
  shared ground for the batch queue (issue #5).
- **Generated TypeDoc API reference** — `npm run docs` (TypeDoc) generates a full
  reference from the `src/index.ts` exports into `dist/api/`, published alongside
  the Pages demo at `/api/`. Wired into `npm run build` so Pages picks it up with
  no workflow change; `docs/api.md` links to it. Exported `TickInput` to complete
  the public surface (issue #6).
- **Concepts guide** (`docs/concepts.md`) — a newcomer-friendly narrative of the
  cost-safety model: TTL vs idle vs cost limit, why TTL always terminates (never
  stops), and the absolute-deadline invariant. Cross-linked with
  `docs/lifecycle.md` (issue #7).
- **Hermetic EC2Provider unit tests** (`src/aws/ec2.test.ts`) — stub the AWS SDK
  `send` so the real command classes still build their request, covering state
  mapping, tag decode, filter/market-option construction, and error paths with
  no substrate emulator required (issue #8).
- **UI test coverage** (`src/ui/*.test.ts`) — happy-dom-based tests for the
  dashboard (launch-form wiring, instance-card actions, meters, log), the
  terminal (command execution, history, refresh-on-mutate), and the modals
  (confirm + backend picker). Added `happy-dom` as a dev dependency (issue #1).
- **user-data bootstrap tests** (`src/aws/userdata.test.ts`) — spored install
  script shape and UTF-8-safe base64 encoding.
- Coverage now ~91% overall (from ~51%), clearing the v0.2.0 ≥75% target.
- Initial public release scaffolding: Apache-2.0 license, contributor guide,
  CI (typecheck + test + build), and documentation.
- **Core lifecycle engine** (`src/core/lifecycle.ts`) — a faithful port of the
  spore.host `spored` monitor loop: completion → TTL (always terminate) → cost
  limit → idle, with 5-minute / 90%-budget warnings. Pure and deterministic.
- **`SpawnClient`** (`src/core/client.ts`) — the public API: a provider-agnostic
  façade with a clock (real or accelerated sim), a monitor loop, and a typed
  event stream.
- **Providers** — `MockProvider` (in-memory, default, non-billable) and
  `EC2Provider` (`@aws-sdk/client-ec2` v3, direct to AWS or a substrate emulator).
- **`spawn:*` tag contract** (`src/core/tags.ts`) — wire-compatible with the Go
  `spawn` tool, including Go-form durations and RFC3339 timestamps.
- **GUI** (primary) — launch form, live instance cards with action buttons,
  TTL/cost meters, lifecycle log, backend/credentials picker, sim-speed control.
- **Terminal** (secondary) — the full `spawn` CLI surface over the same client.
- **Tests** — lifecycle, client end-to-end, CLI, and live integration tests
  against a substrate emulator (auto-skip when unreachable).

[Unreleased]: https://github.com/spore-host/spawn-ts/compare/v0.10.1...HEAD
[0.10.1]: https://github.com/spore-host/spawn-ts/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/spore-host/spawn-ts/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/spore-host/spawn-ts/compare/v0.8.1...v0.9.0
[0.8.1]: https://github.com/spore-host/spawn-ts/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/spore-host/spawn-ts/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/spore-host/spawn-ts/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/spore-host/spawn-ts/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/spore-host/spawn-ts/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/spore-host/spawn-ts/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/spore-host/spawn-ts/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/spore-host/spawn-ts/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/spore-host/spawn-ts/releases/tag/v0.2.0
