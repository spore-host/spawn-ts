# Architecture

spawn-ts is **API-first**. The core is a framework-free TypeScript library that
ports the lifecycle model of the Go [`spawn`](https://github.com/spore-host/spawn)
tool; the GUI and terminal are two consumers of that library.

```
┌────────────────────────────────────────────────────────────┐
│                         src/ui                               │
│   dashboard.ts (GUI, primary)   terminal.ts (CLI, secondary) │
│                     modals.ts · main.ts                      │
└───────────────┬───────────────────────────┬─────────────────┘
                │ consumes                   │ consumes
        ┌───────▼───────────────────────────▼────────┐
        │              SpawnClient (core/client.ts)   │
        │  clock · monitor loop · typed event stream  │
        └───────┬───────────────────────────┬─────────┘
                │ uses                       │ drives
        ┌───────▼─────────┐         ┌────────▼──────────┐
        │ lifecycle.ts    │         │  Provider          │
        │ (pure engine)   │         │  (interface)       │
        └─────────────────┘         └───┬───────────┬────┘
                                        │           │
                              MockProvider     EC2Provider
                              (in-memory)      (aws-sdk / substrate)
```

## Layers

### `src/core` — the API (no DOM)

| File | Responsibility |
|------|----------------|
| `types.ts` | Domain model: `LaunchSpec`, `ManagedInstance`, lifecycle types. |
| `duration.ts` | Go-compatible duration parse/format (`4h`, `1h30m`). |
| `tags.ts` | The `spawn:*` tag wire-contract; encode/decode config; the 50-tag check and its reserve for spored's own tags. |
| `launchconfig.ts` | The launch config object (`spawn:config`, spawn#1359) spored 0.150.0 reads its launch-fixed settings from, in Go's canonical bytes; the user data seeds it into spored's cache (#110). |
| `lifecycle.ts` | Pure decision engine — a port of `spored`'s `checkAndAct`. |
| `provider.ts` | The compute-backend interface. |
| `mock.ts` | In-memory provider (default; non-billable; sim clock). |
| `client.ts` | `SpawnClient` — public façade: clock, monitor loop, events. |

### `src/aws`

- `ec2.ts` — `EC2Provider` over `@aws-sdk/client-ec2` v3; targets real AWS or a
  substrate emulator by endpoint.
- `userdata.ts` — the instance bootstrap that installs `spored`, so instances
  self-terminate even with the browser closed. It is Go spawn's release-build
  user data (`pkg/launcher` `BuildLinuxBootstrap`, spawn#1274), rendered for a
  pinned spawn release (`SPAWN_BOOTSTRAP_VERSION`, 0.150.0): a short stub that
  fetches the bootstrap body that release published in every
  `spawn-binaries-<region>` bucket, refuses it unless its sha256 is the pinned
  one **and** its signature verifies against the spore.host key the launcher
  carries, and only then runs it. The body installs that same release's
  `spored` from `spawn/versions/<version>/` (spawn#1412), never the unversioned
  latest, and any failure before `spored` is running terminates the instance
  (`spawn_fatal_retire`). `userdata.test.ts` holds Go's own output for the same
  inputs (`scripts/gen-go-fixtures.sh`) and requires byte equality. Moving the
  pin is a contract change (which settings that spored reads from tags): see
  #108, #110 and the comment on `SPAWN_BOOTSTRAP_VERSION`.
- `lifecycle.ts` — the creator half of spore.host's shared-account lifecycle
  lease (the DynamoDB table `spore-host-lifecycle`), ported from libs
  `lifecycle.MarkActive`. Not the TTL engine in `core/lifecycle.ts`. Its
  requests are a wire contract with Go: `lifecycle.contract.test.ts` replays
  what libs sends (`scripts/gen-lifecycle-fixtures.sh`).
- `lifecyclemark.ts` — spawn-ts's caller of it, ported from Go spawn's
  `pkg/lifecyclemark`: which scopes a launch marks, the infra-account and
  partition skips, a running teardown's refusal of the launch
  (`TeardownRunningError`), the 5 s bound on each table call, refused and
  unreachable tables skipped, a partition skipped whose tables rejected the
  credentials outright, one log line for any other failure. It imports
  `@aws-sdk/client-dynamodb` lazily, on the first real launch. See
  [api.md](api.md#the-lifecycle-lease-143).

### `src/cli`

- `args.ts` — argv tokenizer + flag parser.
- `commands.ts` — `spawn` subcommand handlers, returning text output.

### `src/ui`

The only DOM code: the dashboard (primary), terminal (secondary), modals, and
`main.ts` wiring.

## Design principles

1. **`core` is DOM-free and deterministic.** Every decision is a pure function of
   inputs + an injected clock; no `Date.now()` inside the engine. This is what
   makes the same logic run in the browser, in tests, and against substrate's
   controllable clock.
2. **The provider is the only backend seam.** Swap mock ↔ real AWS ↔ substrate
   without touching lifecycle, CLI, or UI.
3. **Tags are the source of truth**, exactly as in the Go tool — so an instance
   launched here is managed identically by a real `spored`.

See [lifecycle.md](lifecycle.md) for the engine and [api.md](api.md) for the
`SpawnClient` reference.
