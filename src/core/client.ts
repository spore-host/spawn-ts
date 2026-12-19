// SpawnClient — the public API of spawn-ts. This is the primary deliverable:
// a clean, framework-free façade over a Provider and the lifecycle engine that
// any consumer (the GUI, the terminal, tests, another app) drives the same way.
//
// It owns three things the raw Provider does not:
//   1. a monitor loop — on a simulated backend (MockProvider) it runs the
//      lifecycle engine, mirroring spored's checkAndAct, so a demo's TTL/cost/
//      idle play out; on any other backend it only OBSERVES (see LifecycleMode),
//      because spored and the reaper own enforcement there (#126);
//   2. a clock — real wall-time, or an accelerated/steppable sim clock so a 4h
//      TTL can play out in seconds (and to line up with substrate's controllable
//      clock later);
//   3. events — a typed subscription stream (state changes, warnings, actions)
//      so a GUI can render live without polling internals.
//
// Everything is provider-agnostic: swap MockProvider ↔ EC2Provider without
// touching this file or its consumers.

import type { LaunchOptions, Provider } from "./provider.js";
import type {
  LaunchSpec,
  LifecycleAction,
  ManagedInstance,
  SweepMembership,
  JobArrayMembership,
  MpiMembership,
  LifecycleHooks,
} from "./types.js";
import { evaluate, computeExtension, ttlDeadline } from "./lifecycle.js";
import { findOrphans, type Orphan } from "./orphans.js";
import { evaluateBounds, stopBlocker } from "./bounds.js";
import { parseDuration, parseLifetimeDuration, formatDuration } from "./duration.js";
import { tag } from "./tags.js";
import { requireInstanceId } from "./resolve.js";
import { SpawnError, toSpawnError, type SpawnOperation } from "./errors.js";
import { MockProvider } from "./mock.js";
import { FanOut, type FanOutMemberStatus, type FanOutSummary } from "./fanout.js";
import { buildSweep, Sweep, type SweepOptions } from "./sweep.js";
import { buildQueue, Queue, type QueueConfig, type QueueOptions } from "./queue.js";
import { buildJobArray, JobArray, type JobArrayOptions } from "./jobarray.js";
import type { ParamSpec } from "./params.js";
import { validateDeclarations, type PluginDeclaration } from "./plugins.js";

export type SpawnEvent =
  | { type: "instances"; instances: ManagedInstance[] }
  | { type: "launched"; instance: ManagedInstance }
  | { type: "action"; instance: string; action: LifecycleAction; rule: string; reason: string }
  | { type: "warning"; instance: string; rule: string; message: string }
  | { type: "info"; instance: string; message: string }
  | { type: "provider"; label: string; isReal: boolean }
  | { type: "sweep"; id: string; name: string; summary: FanOutSummary; done: boolean }
  | { type: "queue"; id: string; name: string; summary: FanOutSummary; done: boolean }
  | { type: "jobarray"; id: string; name: string; summary: FanOutSummary; done: boolean }
  /**
   * A failure nobody awaited: a refresh (DescribeInstances) the monitor or a
   * post-action refresh ran, or a monitor tick (#125). An awaited call rejects
   * with the same SpawnError instead. `error.operation` says which.
   */
  | { type: "error"; error: SpawnError };

/**
 * What the client knows about the instance list (#125). `instances` is the last
 * list that loaded; on `"error"` it is stale (or empty, if no list ever loaded)
 * and must not be shown as "you have no instances".
 */
export interface ListState {
  /** `"loading"` until the first refresh settles. */
  status: "loading" | "ok" | "error";
  instances: ManagedInstance[];
  /** When the shown `instances` were fetched (client clock, ms), if ever. */
  checkedAtMs?: number;
  /** Why the latest refresh failed; set only when `status` is `"error"`. */
  error?: SpawnError;
}

export type EventHandler = (e: SpawnEvent) => void;

/**
 * What the monitor loop does with a lifecycle decision (#126).
 *
 * - `"observe"`: read-only. The loop refreshes the instance list and emits
 *   warnings (TTL / cost nearing), and never stops, hibernates or terminates
 *   anything. Lifetime enforcement on a real instance belongs to spored on the
 *   box and the out-of-band reaper; a browser tab has no activity signal for
 *   idle, and a second, weaker enforcer that runs only while a tab is open adds
 *   risk and no safety. The default for every backend except a simulation.
 * - `"simulate"`: runs the lifecycle engine (completion > TTL > cost > idle) and
 *   applies its decisions. Only allowed on a simulated backend (MockProvider),
 *   whose activity clock (`lastActivityMs`, advanced by `simTick`) IS the idle
 *   signal. It is the default there, so the demo still plays a 4h TTL out.
 *
 * There is deliberately no mode that enforces against EC2: the old loop did,
 * with `isIdle: true` hardcoded, and stopped busy CLI jobs one idle-timeout
 * after launch whenever a portal tab was open (#126).
 *
 * Sweeps, queues and job arrays the client itself started are still advanced
 * in both modes: launching their members, and draining a non-viable job array,
 * are part of the operation the caller asked for, not lifecycle enforcement.
 */
export type LifecycleMode = "observe" | "simulate";

/** A provider is a simulation when it is non-billable AND advances its own clock. */
function isSimulated(p: Provider): boolean {
  return !p.isReal && typeof (p as Partial<MockProvider>).simTick === "function";
}

export interface ClientOptions {
  /** Provider backend. Defaults to a non-billable in-memory MockProvider. */
  provider?: Provider;
  /**
   * Monitor-loop behaviour; see {@link LifecycleMode}. Defaults to `"simulate"`
   * for a MockProvider and `"observe"` for everything else (EC2, substrate).
   * Passing `"simulate"` with a non-simulated provider throws.
   */
  lifecycle?: LifecycleMode;
  /**
   * Clock. "real" tracks wall time; a number is a sim-speed multiplier
   * (e.g. 60 = one simulated minute per real second). Sim mode only applies to
   * MockProvider; real providers are pinned to realtime.
   */
  clock?: "real" | number;
  /** Sim start epoch (ms). Fixed default keeps demo cost/TTL math reproducible. */
  startMs?: number;
}

export interface LaunchInput {
  name: string;
  instanceType?: string;
  region?: string;
  ami?: string;
  keyPair?: string;
  spot?: boolean;
  /** DNS label override; defaults to a slugified `name` (see LaunchSpec.dnsName). */
  dnsName?: string;
  /** Any Go-form duration string ("4h") or ms number. 0/absent = none. */
  ttl?: string | number;
  idleTimeout?: string | number;
  hibernateOnIdle?: boolean;
  idleCpuPercent?: number;
  costLimit?: number;
  pricePerHour?: number;
  onComplete?: LifecycleAction | "";
  completionFile?: string;
  completionDelay?: string | number;
  /** Idle-SSH-shell auto-logout (Go-form duration or ms). 0/absent = disabled. */
  sessionTimeout?: string | number;
  /**
   * Bypass the "real launch needs a bound" refusal (see `evaluateBounds`). Only
   * clears the refusal — a launch whose only bounds are spored-dependent still
   * emits its warning, because that one isn't the caller opting into a known
   * risk, it's a limit that may quietly not be enforced at all.
   */
  allowUnbounded?: boolean;
  /** Parameter-sweep membership; stamps spawn:sweep-* / spawn:param:* tags. */
  sweep?: SweepMembership;
  /** Job-array membership; stamps spawn:job-array-* tags. */
  jobArray?: JobArrayMembership;
  /**
   * MPI declaration; stamps spawn:mpi-enabled + spawn:mpi-processes-per-node
   * (#52). Tag-emit only: it makes the launch *recognisable* as MPI to the Go CLI
   * and the portal, and does not orchestrate a collective launch — EFA validation
   * and placement groups are out of a browser's reach. See
   * docs/execution-shapes.md.
   */
  mpi?: MpiMembership;
  /** Daemon-enforced lifecycle hooks; stamps the pre-stop/webhook/notify tags. */
  hooks?: LifecycleHooks;
  /**
   * Plugins to install at launch, carried in user-data as /etc/spawn/plugins.json
   * (#53). Only the seven remote-only plugins work this way — see
   * `LAUNCH_DECLARABLE_PLUGINS`. Anything else makes `launch()` throw with the
   * reason, before any instance exists: the alternative is a running instance
   * missing a plugin the caller asked for and nothing to explain it.
   */
  plugins?: PluginDeclaration[];
  /**
   * Keep the instance if the launch fails after it was created (Go
   * `--keep-on-error`, #1298). Default: it is terminated, because the caller
   * sees a failure and nobody is watching an instance that bills.
   */
  keepOnError?: boolean;
  /**
   * The launch intent's RunInstances idempotency token (#129, spore-host#673).
   * Mint one per thing the user means to launch (`newLaunchToken()`) and pass
   * the same one on every attempt at it, a double-click or a retry after a lost
   * response included: EC2 then returns the instance the first attempt created
   * rather than launching another, and concurrent `launch()` calls with one
   * token share a single request. Mint a new one when the user changes what
   * they're launching, or EC2 answers IdempotentParameterMismatch. Absent: a
   * fresh token per call, which covers only the SDK's own retries (Go's
   * behaviour for a CLI invocation).
   */
  clientToken?: string;
}

/** A launch shared by every concurrent call with its clientToken. */
interface SharedLaunch {
  promise: Promise<ManagedInstance>;
  /** Aborts the launch: only when no caller still waits on it. */
  controller: AbortController;
  /** Callers still waiting (a caller with no signal never stops). */
  live: number;
}

/**
 * The rejection of a launch its caller aborted: code `Aborted`, the signal's
 * reason as the cause. `others` is how many callers sharing its clientToken
 * still wait on it, for whom it goes on.
 */
function abortedLaunch(signal: AbortSignal, others = 0): SpawnError {
  const reason: unknown = signal.reason;
  const why = reason instanceof Error ? reason.message : reason === undefined ? "aborted" : String(reason);
  const message =
    others > 0
      ? `launch aborted by this caller (${why}); it goes on for the ${others} other caller(s) sharing its clientToken`
      : `launch aborted before anything was created (${why})`;
  return new SpawnError({ operation: "launch", message, code: "Aborted", aws: false, cause: reason });
}

/** A new launch-intent token for `LaunchInput.clientToken`. */
export function newLaunchToken(): string {
  return `spawn-ts-${globalThis.crypto.randomUUID()}`;
}

export class SpawnClient {
  private provider: Provider;
  private handlers = new Set<EventHandler>();
  private speed: number; // 1 = realtime
  private clockMs: number;
  /** What the caller asked for, if anything; re-applied on setProvider. */
  private requestedMode?: LifecycleMode;
  private mode: LifecycleMode;
  private timer: ReturnType<typeof setInterval> | null = null;
  private warned = new Set<string>();
  private lastInstances: ManagedInstance[] = [];
  /** In-flight launches by clientToken, so one intent makes one request. */
  private launching = new Map<string, SharedLaunch>();
  private listStatus: ListState = { status: "loading", instances: [] };
  /** Active fan-outs (sweeps/queues/job arrays) pumped on each monitor tick. */
  private fanOuts = new Map<
    string,
    {
      kind: "sweep" | "queue" | "jobarray";
      name: string;
      fanOut: FanOut;
      /**
       * Set for job arrays only, so `pumpFanOuts` can wind down a non-viable
       * one (#52). The FanOut alone isn't enough: it reports non-viability but
       * deliberately holds no lifecycle authority, and `--min-viable` is a
       * job-array concept — a sweep or queue has no viability threshold.
       */
      array?: JobArray;
    }
  >();

  constructor(opts: ClientOptions = {}) {
    this.provider = opts.provider ?? new MockProvider();
    if (opts.lifecycle === "simulate" && !isSimulated(this.provider)) {
      throw new Error(
        `lifecycle "simulate" needs a simulated provider (MockProvider), not ${this.provider.label}: ` +
          "on a real backend spored and the reaper enforce lifetimes, and this client only observes",
      );
    }
    this.requestedMode = opts.lifecycle;
    this.mode = this.modeFor(this.provider);
    this.speed = opts.clock === "real" || opts.clock === undefined ? 1 : opts.clock;
    if (this.provider.isReal) this.speed = 1;
    this.clockMs = opts.startMs ?? Date.UTC(2026, 6, 20, 12, 0, 0);
  }

  // ---- provider + clock ----

  get backend(): { label: string; isReal: boolean } {
    return { label: this.provider.label, isReal: this.provider.isReal };
  }

  /** The active provider — exposed so the CLI/terminal can build a ShellCtx. */
  get activeProvider(): Provider {
    return this.provider;
  }

  now(): number {
    return this.provider.isReal ? Date.now() : this.clockMs;
  }

  /**
   * What the monitor loop does with lifecycle decisions for the current
   * provider: `"observe"` (never mutates) or `"simulate"` (MockProvider only).
   */
  get lifecycleMode(): LifecycleMode {
    return this.mode;
  }

  private modeFor(p: Provider): LifecycleMode {
    return this.requestedMode !== "observe" && isSimulated(p) ? "simulate" : "observe";
  }

  /**
   * Swap the compute backend at runtime (e.g. mock → real AWS from a creds form).
   * The lifecycle mode follows the provider: a switch to anything but a
   * simulation makes the client a viewer, whatever it was constructed with.
   */
  setProvider(p: Provider): void {
    this.provider = p;
    this.mode = this.modeFor(p);
    this.warned.clear();
    if (p.isReal) this.speed = 1;
    this.lastInstances = [];
    this.listStatus = { status: "loading", instances: [] };
    this.emit({ type: "provider", label: p.label, isReal: p.isReal });
    // Failure is recorded in listState and emitted as an "error" event.
    void this.refresh().catch(() => undefined);
  }

  /** Set sim speed (mock only). 1 = realtime, 60 = 1 min/sec. */
  setSpeed(multiplier: number): void {
    if (!this.provider.isReal) this.speed = Math.max(0, multiplier);
  }

  // ---- events ----

  on(fn: EventHandler): () => void {
    this.handlers.add(fn);
    return () => this.handlers.delete(fn);
  }
  private emit(e: SpawnEvent): void {
    for (const fn of this.handlers) fn(e);
  }

  // ---- lifecycle loop ----

  /** Begin the monitor loop (ticks every `intervalMs` of wall time). */
  startMonitor(intervalMs = 250): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      this.tick(intervalMs).catch((err) => this.reportUnawaited(err, "monitor"));
    }, intervalMs);
  }
  stopMonitor(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Advance the sim clock by a duration and run one tick (mock only, for tests/step). */
  async step(by: string | number): Promise<void> {
    const ms = typeof by === "number" ? by : parseDuration(by) ?? 0;
    await this.tick(ms, /*advanceByArg*/ true);
  }

  private async tick(deltaWallMs: number, explicit = false): Promise<void> {
    const prev = this.clockMs;
    if (this.provider.isReal) {
      this.clockMs = Date.now();
    } else {
      this.clockMs += explicit ? deltaWallMs : this.speed * deltaWallMs;
      const mock = this.provider as MockProvider;
      mock.simTick?.(this.clockMs, prev, { busy: () => false });
    }

    await this.refresh();
    if (this.mode === "observe") {
      this.emitWarnings();
      await this.pumpFanOuts();
      return;
    }
    for (const inst of this.lastInstances) {
      if (inst.state !== "running") continue;
      // "simulate" only, i.e. a MockProvider: its sim clock moves
      // lastActivityMs, so "idle since lastActivityMs" is the sim's own
      // activity signal. Never reached for EC2 (#126).
      const res = evaluate(inst, {
        nowMs: this.now(),
        completionFilePresent: false,
        isIdle: true,
      });
      for (const w of res.warnings) {
        const key = `${inst.instanceId}:${w.rule}`;
        if (this.warned.has(key)) continue;
        this.warned.add(key);
        this.emit({ type: "warning", instance: inst.name, rule: w.rule, message: w.message });
      }
      if (res.decision) {
        this.emit({
          type: "action",
          instance: inst.name,
          action: res.decision.action,
          rule: res.decision.rule,
          reason: res.decision.reason,
        });
        await this.applyAction(inst, res.decision.action);
      }
    }
    await this.refresh();
    await this.pumpFanOuts();
  }

  /**
   * The observe-mode half of a tick: the engine's warnings (TTL / cost nearing),
   * each once per instance and rule, and nothing else. Decisions are discarded:
   * spored and the reaper act on them. Idle is evaluated as NOT idle, because
   * nothing here can see activity on the box, so it can neither warn about nor
   * act on idleness.
   */
  private emitWarnings(): void {
    for (const inst of this.lastInstances) {
      if (inst.state !== "running") continue;
      const res = evaluate(inst, { nowMs: this.now(), completionFilePresent: false, isIdle: false });
      for (const w of res.warnings) {
        const key = `${inst.instanceId}:${w.rule}`;
        if (this.warned.has(key)) continue;
        this.warned.add(key);
        this.emit({ type: "warning", instance: inst.name, rule: w.rule, message: w.message });
      }
    }
  }

  /**
   * Advance every registered fan-out (sweep/queue/job array) one step, wind down
   * any array that can no longer meet `--min-viable`, emit its progress, and drop
   * it once complete. Called after each monitor tick so members launch as slots
   * free and statuses reconcile against the freshly-refreshed list.
   */
  private async pumpFanOuts(): Promise<void> {
    if (this.fanOuts.size === 0) return;
    for (const [id, { kind, name, fanOut, array }] of [...this.fanOuts]) {
      await fanOut.pump(this.now());
      // A non-viable array is drained here rather than left for the caller to
      // notice, because the cost of forgetting is instances that bill for a job
      // that cannot be done — Go drains for that stated reason ("Drain surviving
      // instances so nothing idles and bills", cohort/reconcile.go:298). Runs
      // before the event so the summary a consumer receives already reflects the
      // wind-down having been attempted. Each survivor is reported once even
      // across overlapping pumps, so one instance yields one terminate event.
      if (array) await this.enforceArrayViability(array);
      const done = fanOut.isComplete;
      this.emit({ type: kind, id, name, summary: fanOut.summary, done });
      if (done) this.fanOuts.delete(id);
    }
    // Launches during the pump changed the world; reflect it.
    await this.refresh();
  }

  /**
   * Drain a non-viable job array and report what happened, as events rather than
   * silently (#52).
   *
   * Terminations are emitted as `action` events with rule `min-viable` — the same
   * event shape a TTL or cost-limit terminate uses, because this is the same kind
   * of thing: an automatic, cost-driven termination the user did not ask for and
   * must be told about. An instance that could NOT be terminated emits a warning:
   * a failed drain is the case where money keeps being spent, so it is the last
   * thing that should be quiet.
   */
  private async enforceArrayViability(array: JobArray): Promise<void> {
    const { terminated, failed } = await array.enforceViability();
    const shortfall = `only ${array.summary.viableCandidates} of ${array.size} members can come up, below --min-viable ${array.summary.minViable}`;
    for (const instanceId of terminated) {
      this.emit({
        type: "action",
        instance: instanceId,
        action: "terminate",
        rule: "min-viable",
        reason: `job array ${array.id} is non-viable: ${shortfall}`,
      });
    }
    for (const instanceId of failed) {
      this.emit({
        type: "warning",
        instance: instanceId,
        rule: "min-viable",
        message: `could not terminate this member of non-viable job array ${array.id} — it may still be billing`,
      });
    }
  }

  // ---- sweeps / fan-out ----

  /**
   * Start a parameter sweep: expand the spec into members and register a fan-out
   * that the monitor loop pumps each tick (launching members as the concurrency
   * cap allows). Returns the built Sweep for identity/inspection. Progress is
   * delivered via "sweep" events; call startMonitor() (or step() in tests) to
   * drive it. A real launch inherits the same cost-safety guard as launch().
   */
  startSweep(spec: ParamSpec | string, opts: SweepOptions = {}): Sweep {
    const built = buildSweep(spec, { nowMs: this.now(), ...opts });
    const fanOut = new FanOut(this, built.members, {
      maxConcurrent: opts.maxConcurrent,
      launchDelayMs: opts.launchDelayMs,
    });
    this.fanOuts.set(built.id, { kind: "sweep", name: built.name, fanOut });
    // Kick the first batch immediately so callers see progress without waiting
    // a full tick; the monitor loop takes over from here.
    void this.pumpFanOuts();
    return new Sweep(built, fanOut);
  }

  /**
   * Start a batch job queue: validate + order the config into a DAG of members
   * and register a fan-out that the monitor loop pumps each tick, launching each
   * job's instance as its dependencies complete and capacity allows. Returns the
   * built Queue; progress arrives via "queue" events. Same cost-safety guard as
   * launch() applies to a real backend.
   */
  startQueue(cfg: QueueConfig, opts: QueueOptions = {}): Queue {
    const built = buildQueue(cfg, { nowMs: this.now(), ...opts });
    const fanOut = new FanOut(this, built.members, {
      maxConcurrent: opts.maxConcurrent,
      launchDelayMs: opts.launchDelayMs,
      onFailure: cfg.onFailure ?? "continue",
    });
    this.fanOuts.set(built.id, { kind: "queue", name: built.name, fanOut });
    void this.pumpFanOuts();
    return new Queue(built, fanOut);
  }

  /**
   * Start a job array: N identical launches from one base input, each stamped
   * with its index via the spawn:job-array-* tags, fanned out under the monitor
   * loop (concurrency cap / launch delay). Returns the built JobArray; progress
   * arrives via "jobarray" events. Same cost-safety guard as launch().
   */
  startJobArray(base: LaunchInput, size: number, opts: JobArrayOptions = {}): JobArray {
    const built = buildJobArray(base, size, { nowMs: this.now(), ...opts });
    const fanOut = new FanOut(this, built.members, {
      maxConcurrent: opts.maxConcurrent,
      launchDelayMs: opts.launchDelayMs,
      minViable: opts.minViable,
    });
    // `this` is passed so the array can enforceViability(): a --min-viable array
    // that can't reach its threshold winds itself down. The array is registered
    // alongside its fan-out so pumpFanOuts() performs that automatically each
    // tick, rather than leaving it to a caller who has to remember.
    const array = new JobArray(built, fanOut, this);
    this.fanOuts.set(built.id, { kind: "jobarray", name: built.name, fanOut, array });
    void this.pumpFanOuts();
    return array;
  }

  /** Snapshot of a registered fan-out's per-member status, or null if unknown. */
  sweepStatus(id: string): FanOutMemberStatus[] | null {
    return this.fanOuts.get(id)?.fanOut.status ?? null;
  }

  /** Ids of fan-outs (sweeps + queues) still running. */
  activeSweeps(): string[] {
    return [...this.fanOuts.keys()];
  }

  // ---- operations ----

  /**
   * Re-read the instance list. Rejects with a SpawnError (operation `"list"`)
   * when the provider can't list, and never resolves to an empty list for a
   * failed DescribeInstances: the last good list stays in `list()`, and
   * `listState` says it is stale (#125).
   */
  async refresh(): Promise<ManagedInstance[]> {
    let insts: ManagedInstance[];
    try {
      insts = await this.provider.list(true);
    } catch (err) {
      const error = toSpawnError(err, "list");
      this.listStatus = { ...this.listStatus, status: "error", error };
      this.emit({ type: "error", error });
      throw error;
    }
    this.lastInstances = insts;
    this.listStatus = { status: "ok", instances: insts, checkedAtMs: this.now() };
    this.emit({ type: "instances", instances: this.lastInstances });
    return this.lastInstances;
  }

  /**
   * The last list that loaded. Empty both before the first refresh and when no
   * refresh ever succeeded: read `listState.status` before treating empty as
   * "no instances".
   */
  list(): ManagedInstance[] {
    return this.lastInstances;
  }

  /** Whether the list is loading, current, or stale after a failure (#125). */
  get listState(): ListState {
    return this.listStatus;
  }

  /**
   * A refresh after an operation that already succeeded. Its failure must not
   * turn that success into a rejection (the stop happened), so it is reported
   * through listState and an "error" event instead.
   */
  private async refreshAfter(): Promise<void> {
    await this.refresh().catch(() => undefined);
  }

  /** Report a failure nobody is awaiting. A failed refresh has reported itself. */
  private reportUnawaited(err: unknown, operation: SpawnOperation): void {
    if (err instanceof SpawnError && err.operation === "list") return;
    this.emit({ type: "error", error: toSpawnError(err, operation) });
  }

  /** Run one instance operation, rejecting with a SpawnError that names it. */
  private async act<T>(operation: SpawnOperation, instanceId: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throw toSpawnError(err, operation, instanceId);
    }
  }

  /**
   * Orphans among the currently-known instances: managed + live + past their
   * TTL deadline by the grace window (spored should have reaped them but didn't
   * — the #19 failure mode). Call refresh() first for fresh data. Pure detection;
   * reaping is a separate, confirmed action (reapOrphans).
   */
  findOrphans(graceMs?: number): Orphan[] {
    return findOrphans(this.lastInstances, this.now(), graceMs);
  }

  /**
   * Terminate the given orphans (or all currently-detected ones). Returns the
   * instance ids terminated. The caller is responsible for confirming first —
   * this always terminates. Emits an "info" event per reap and refreshes.
   */
  async reapOrphans(orphans: Orphan[] = this.findOrphans()): Promise<string[]> {
    const reaped: string[] = [];
    for (const o of orphans) {
      await this.act("terminate", o.instance.instanceId, () =>
        this.provider.terminate(o.instance.instanceId, "orphan reaper (TTL exceeded)"),
      );
      this.emit({
        type: "info",
        instance: o.instance.name,
        message: `reaped orphan ${o.instance.instanceId} (${Math.round(o.overdueByMs / 60_000)}m past TTL)`,
      });
      reaped.push(o.instance.instanceId);
    }
    if (reaped.length) await this.refreshAfter();
    return reaped;
  }

  /**
   * Read one instance, by id or by Name. A Name resolves as Go's does (live
   * instances only; ambiguous throws AmbiguousNameError). Read-only: every
   * method that changes an instance takes its id (#128).
   */
  async get(nameOrId: string): Promise<ManagedInstance | null> {
    return this.provider.get(nameOrId);
  }

  /**
   * Launch one instance. Rejects with a SpawnError (operation `"launch"`): code
   * `LaunchRefused` for a launch refused before any AWS call, `TeardownRunning`
   * when a teardown running in the account's lifecycle lease refused it before
   * `RunInstances` (#150), else the AWS code (`InsufficientInstanceCapacity`,
   * `UnauthorizedOperation`, …) when AWS gave one. The message is unchanged
   * from what it was before typing (#125).
   *
   * `opts.signal` abandons the launch before anything is created: the call
   * rejects with code `Aborted`, including while it waits on the account's
   * lifecycle lease (spawn-ts#143). Concurrent calls with one `clientToken`
   * share one request: a caller whose signal aborts stops waiting and is
   * rejected alone, and the request itself is abandoned only once every
   * caller's signal has aborted (a caller with no signal never aborts it).
   */
  launch(input: LaunchInput, opts: LaunchOptions = {}): Promise<ManagedInstance> {
    const { signal } = opts;
    if (signal?.aborted) return Promise.reject(abortedLaunch(signal));
    const token = input.clientToken;
    if (!token) return this.launchOnce(input, signal);
    let shared = this.launching.get(token);
    if (!shared) {
      const controller = new AbortController();
      const sh: SharedLaunch = { controller, live: 0, promise: this.launchOnce(input, controller.signal) };
      this.launching.set(token, sh);
      const done = () => {
        if (this.launching.get(token) === sh) this.launching.delete(token);
      };
      sh.promise.then(done, done);
      shared = sh;
    }
    return this.joinLaunch(shared, token, signal);
  }

  /**
   * One caller of a shared launch. Without a signal it gets the shared promise
   * itself, as before (no extra microtask for the fan-out pumps); with one, a
   * promise that rejects when that signal aborts, and the last caller to abort
   * abandons the launch.
   */
  private joinLaunch(sh: SharedLaunch, token: string, signal?: AbortSignal): Promise<ManagedInstance> {
    sh.live++;
    if (!signal) return sh.promise;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const others = --sh.live;
        reject(abortedLaunch(signal, others));
        if (others === 0) {
          // A later call with this token starts afresh rather than joining an abandoned launch.
          if (this.launching.get(token) === sh) this.launching.delete(token);
          sh.controller.abort(signal.reason);
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      sh.promise.then(
        (inst) => {
          signal.removeEventListener("abort", onAbort);
          resolve(inst);
        },
        (err: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  // Typed at each throw rather than by wrapping the whole method: a wrapper
  // promise adds a microtask per launch, and fan-out pumps (sweeps, queues,
  // arrays) are sensitive to that ordering.
  private async launchOnce(input: LaunchInput, signal?: AbortSignal): Promise<ManagedInstance> {
    const refused = (message: string) =>
      new SpawnError({ operation: "launch", message, code: "LaunchRefused", aws: false });
    let spec: LaunchSpec;
    try {
      spec = this.toSpec(input);
    } catch (err) {
      throw refused((err as Error).message);
    }
    // Shared with the CLI's `launch` (src/cli/commands.ts), which reaches the
    // provider directly — one definition so the two can't drift apart.
    const verdict = evaluateBounds(spec, this.provider.isReal);
    if (verdict.refuse && !input.allowUnbounded) throw refused(verdict.refuse);

    // A plugin the launch-time path can't honour is refused BEFORE the launch,
    // not dropped from it. `validateDeclarations` returns rejections so a caller
    // *can* proceed with the accepted subset, and the provider filters to that
    // subset defensively (ec2.ts:162) — but proceeding is the wrong call here:
    // nothing has been billed yet, the fix is a one-word edit, and the
    // alternative is a running instance missing a plugin the caller asked for
    // with only a log line to explain it. Refusing costs a retry; launching
    // costs an instance that can't do the job it was launched for.
    //
    // This diverges from Go, which writes any ref straight into
    // /etc/spawn/plugins.json and lets a push-dependent plugin park at
    // StatusWaitingForPush on the box (pkg/pluginruntime/runtime.go:62). That
    // failure is invisible from the launch side, which is exactly why it's
    // caught here instead.
    if (spec.plugins?.length) {
      const { rejected } = validateDeclarations(spec.plugins);
      if (rejected.length) {
        throw refused(rejected.map((r) => `plugin "${r.ref}": ${r.reason}`).join("\n"));
      }
    }

    let inst: ManagedInstance;
    try {
      inst = await this.provider.launch(spec, this.now(), { signal });
    } catch (err) {
      // Aborted only when it is this launch's own abort: the provider stopped
      // on the signal's reason, before creating anything. An error a provider
      // happens to name AbortError, or an AWS answer to a RunInstances sent
      // before the abort, keeps its own code.
      if (signal?.aborted && err === signal.reason) throw abortedLaunch(signal);
      throw toSpawnError(err, "launch");
    }
    // From here the instance exists. If anything below fails, launch() rejects,
    // and a caller told "the launch failed" is not watching an instance that is
    // billing: terminate it unless keepOnError (Go #1298, where one such
    // instance ran 74 hours past a 4h TTL).
    try {
      // Emitted AFTER the launch so it names a real instance, and only for a real
      // provider — a mock launch bills nothing, so the caveat would be noise. A
      // spored-dependent bound is not the same promise as a TTL, and a caller who
      // isn't told assumes it is.
      if (verdict.warn && this.provider.isReal) {
        this.emit({ type: "warning", instance: inst.name, rule: "unbounded", message: verdict.warn });
      }
      this.emit({ type: "launched", instance: inst });
      await this.refresh();
    } catch (err) {
      const cause = (err as Error).message;
      // The cause's code (e.g. the AWS code of a failed refresh), with the
      // message that says what became of the instance.
      const base = toSpawnError(err, "launch", inst.instanceId);
      const fail = (message: string) =>
        new SpawnError({
          operation: "launch",
          instanceId: inst.instanceId,
          code: base.code,
          aws: base.aws,
          httpStatus: base.httpStatus,
          requestId: base.requestId,
          message,
          cause: err,
        });
      if (input.keepOnError) {
        throw fail(
          `${cause}; instance ${inst.instanceId} was KEPT (keepOnError): nothing has confirmed its ` +
            "spored is enforcing its TTL, idle timeout or cost limit, so terminate it yourself when done",
        );
      }
      try {
        await this.provider.terminate(inst.instanceId, "launch failed after the instance was created");
      } catch (terr) {
        throw fail(
          `${cause}; terminating instance ${inst.instanceId} after the failed launch ALSO failed ` +
            `(${(terr as Error).message}): it is still running and billing, terminate it by hand`,
        );
      }
      throw fail(
        `${cause}; instance ${inst.instanceId} was terminated because the launch failed after it was created`,
      );
    }
    return inst;
  }

  // Every method below that changes an instance takes its instance id and
  // refuses anything else, Name included (#128). A Name is not unique: in the
  // portal audit, stop/terminate on a live `test` resolved to a terminated
  // `test`, EC2 accepted the terminate, and the live one kept billing.

  //
  // Each rejects with a SpawnError carrying the operation, the instance id and
  // the AWS code (#125). It resolves only when the provider call succeeded; the
  // refresh after it reports its own failure through listState.

  async terminate(instanceId: string, reason = "user request"): Promise<void> {
    await this.act("terminate", instanceId, async () => {
      const i = await this.resolveId("terminate", instanceId);
      await this.provider.terminate(i.instanceId, reason);
    });
    await this.refreshAfter();
  }
  async stop(instanceId: string, reason = "user request"): Promise<void> {
    await this.act("stop", instanceId, async () => {
      const i = await this.resolveId("stop", instanceId);
      this.checkStoppable(i, "stop");
      await this.provider.stop(i.instanceId, reason);
    });
    await this.refreshAfter();
  }
  async start(instanceId: string): Promise<void> {
    await this.act("start", instanceId, async () => {
      const i = await this.resolveId("start", instanceId);
      await this.provider.start(i.instanceId);
    });
    await this.refreshAfter();
  }
  async hibernate(instanceId: string): Promise<void> {
    await this.act("hibernate", instanceId, async () => {
      const i = await this.resolveId("hibernate", instanceId);
      this.checkStoppable(i, "hibernate");
      await this.provider.hibernate(i.instanceId);
    });
    await this.refreshAfter();
  }

  /**
   * Extend an instance's TTL deadline by a duration. Returns the new deadline (ms).
   *
   * The arithmetic and the safety floor live in `computeExtension` (core/lifecycle.ts),
   * shared with the CLI's `extend` — same reason as the launch guard: two copies of
   * a cost-safety rule drift, and the lenient copy is the one nobody notices.
   *
   * Emits an "info" event when the floor engaged, because the deadline the caller
   * asked for is not the one they got, and an extend that reports plain success
   * after silently clamping is the same class of lie as the unclamped bug.
   */
  async extend(instanceId: string, by: string | number): Promise<number> {
    const deadline = await this.act("extend", instanceId, () => this.extendOnce(instanceId, by));
    await this.refreshAfter();
    return deadline;
  }

  private async extendOnce(instanceId: string, by: string | number): Promise<number> {
    const i = await this.resolveId("extend", instanceId);
    // Accept either TTL form: an instance tagged only spawn:ttl (no absolute
    // deadline) still has a deadline under ttlDeadline()'s launch+ttl fallback,
    // and refusing it here would have made `extend` unusable on exactly those.
    if (!ttlDeadline(i)) throw new Error(`${i.name} has no TTL to extend`);
    const ms = typeof by === "number" ? by : parseDuration(by);
    if (ms === null || ms <= 0) throw new Error(`invalid duration: ${by}`);
    const ext = computeExtension(i, ms, this.now());
    await this.provider.setTags(i.instanceId, ext.tags);
    if (ext.clamped) {
      this.emit({
        type: "info",
        instance: i.name,
        message:
          `TTL had already expired, so the extension was applied from now rather than ` +
          `from the old deadline — new deadline ${new Date(ext.deadlineMs).toISOString()}.`,
      });
    }
    // Ask spored to pick the new deadline up now. Only on a real provider (a mock
    // has no box), and only reported — never awaited for success, never fatal.
    if (this.provider.isReal && this.provider.reloadAgent) {
      const r = await this.provider.reloadAgent(i.instanceId);
      this.emit({
        type: "info",
        instance: i.name,
        message: r.ok
          ? `${r.detail} — spored will apply the new deadline shortly.`
          : `could not reload spored (${r.detail}). The new deadline IS saved to the ` +
            `spawn:ttl-deadline tag, but spored re-reads tags only every ~5 minutes, so ` +
            `it may still act on the old one until then. To apply it now: ` +
            `ssh ${i.tags[tag("local-username")] || "ec2-user"}@${
              i.publicIp || "<instance>"
            } 'sudo spored reload'`,
      });
    }
    return ext.deadlineMs;
  }

  /**
   * Demo affordance: act as if the instance's completion file appeared, i.e.
   * run its on-complete action now. Simulated providers only. On EC2 this was an
   * unconfirmed terminate or stop presented as a demo button (#128); there,
   * spored watches the real completion file.
   */
  async signalComplete(instanceId: string): Promise<void> {
    await this.act("signalComplete", instanceId, () => this.signalCompleteOnce(instanceId));
    await this.refreshAfter();
  }

  private async signalCompleteOnce(instanceId: string): Promise<void> {
    const simulated =
      !this.provider.isReal && typeof (this.provider as Partial<MockProvider>).simTick === "function";
    if (!simulated) {
      throw new Error(
        `signalComplete is a simulation affordance and ${this.provider.label} is not a simulation: ` +
          "spored runs the on-complete action when the completion file appears on the instance. " +
          "To end it now, use terminate or stop.",
      );
    }
    const i = await this.resolveId("signalComplete", instanceId);
    if (!i.onComplete) throw new Error(`${i.name} has no on-complete action`);
    this.emit({
      type: "action",
      instance: i.name,
      action: i.onComplete === "exit" ? "terminate" : i.onComplete,
      rule: "completion",
      reason: "completion signal",
    });
    await this.applyAction(i, i.onComplete);
  }

  // ---- internals ----

  private async applyAction(inst: ManagedInstance, action: LifecycleAction): Promise<void> {
    switch (action) {
      case "terminate":
      case "exit":
        await this.provider.terminate(inst.instanceId, "lifecycle");
        break;
      case "stop":
        await this.provider.stop(inst.instanceId, "lifecycle");
        break;
      case "hibernate":
        await this.provider.hibernate(inst.instanceId);
        break;
    }
  }

  /**
   * Refuse a stop or hibernate EC2 would reject, before calling it (#129): not
   * running, a one-time Spot instance, or hibernate without hibernation
   * configured. Go refuses the first two the same way (cmd/state.go).
   */
  private checkStoppable(i: ManagedInstance, action: "stop" | "hibernate"): void {
    const why = stopBlocker(i, action);
    if (why) {
      throw new SpawnError({ operation: action, instanceId: i.instanceId, code: why.code, aws: false, message: why.message });
    }
  }

  /** The instance `instanceId` names; refuses a Name or anything else that isn't an id. */
  private async resolveId(op: string, instanceId: string): Promise<ManagedInstance> {
    requireInstanceId(op, instanceId);
    const i = await this.provider.get(instanceId);
    if (!i || i.instanceId !== instanceId) {
      throw new Error(`${op}: no spawn-managed instance ${instanceId}`);
    }
    return i;
  }

  private toSpec(input: LaunchInput): LaunchSpec {
    // An unparseable duration is REFUSED, not read as "none" (Go #990). The old
    // `parseDuration(v) ?? 0` turned ttl: "1d" or "4 h" into a launch with no
    // TTL at all, which is the one bound enforced from outside the instance.
    // "" and "0" (and 0) still mean "not set", as LaunchInput documents.
    const dur = (field: string, v: string | number | undefined): number => {
      if (v === undefined || v === "" || v === "0" || v === 0) return 0;
      if (typeof v === "number") {
        if (!Number.isFinite(v) || v < 0) {
          throw new Error(`refusing to launch with ${field} ${v}: a duration must be a non-negative number of ms`);
        }
        return v;
      }
      try {
        return parseLifetimeDuration(v);
      } catch (e) {
        throw new Error(`refusing to launch with ${field} "${v}": ${(e as Error).message}`);
      }
    };
    return {
      name: input.name,
      instanceType: input.instanceType ?? "c6a.xlarge",
      region: input.region ?? this.provider.label.split(":")[1] ?? "us-east-1",
      ami: input.ami,
      keyPair: input.keyPair,
      dnsName: input.dnsName,
      spot: input.spot ?? false,
      ttlMs: dur("ttl", input.ttl),
      idleTimeoutMs: dur("idleTimeout", input.idleTimeout),
      hibernateOnIdle: input.hibernateOnIdle ?? false,
      idleCpuPercent: input.idleCpuPercent ?? 0,
      costLimit: input.costLimit ?? 0,
      onComplete: input.onComplete ?? "",
      completionFile: input.completionFile ?? "",
      completionDelayMs: dur("completionDelay", input.completionDelay),
      pricePerHour: input.pricePerHour ?? 0,
      sessionTimeoutMs: dur("sessionTimeout", input.sessionTimeout),
      sweep: input.sweep,
      jobArray: input.jobArray,
      mpi: input.mpi,
      hooks: input.hooks,
      plugins: input.plugins,
      keepOnError: input.keepOnError,
      clientToken: input.clientToken,
    };
  }
}

/** Convenience re-export so consumers get the whole API from one import. */
export { formatDuration };
