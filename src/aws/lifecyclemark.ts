// spawn-ts's creator half of the shared-account lifecycle lease: a port of Go
// spawn's pkg/lifecyclemark (spawn v0.171.0) over src/aws/lifecycle.ts (libs
// lifecycle's MarkActive). spore-host/spawn-ts#143, part of leave-no-trace
// (spore-host/spore-host#752).
//
// Every spawn-ts path that creates something an idle teardown could later
// delete calls mark first. Today that is one path, EC2Provider.launch, whose one
// create is RunInstances. It marks the launch region, and the global scope when
// the launch uses an IAM instance profile (a global resource the global
// teardown would delete), as Go spawn's launch does (Client.Launch marks the
// region; SetupSporedIAMRole and CreateOrGetInstanceProfile, which a launch
// calls to set up the profile it uses, mark global). Until spawn-ts marked, every
// region stayed "lease unavailable" for an account only spawn-ts launched in,
// so the idle teardown never fired there, and a teardown already holding the
// lease was not fenced by a spawn-ts launch (spore-host/spawn#1657).
//
// # A launch never fails because of the lease
//
// mark never rejects. Whatever goes wrong (the identity may not use the table,
// DynamoDB is throttling, a teardown holds the lease past the wait, the network
// is down), it logs one line through the logger, once per kind of failure and
// table region per marker (one marker per EC2Provider: its credentials are
// fixed), and the launch goes on, as Go's does (pkg/lifecyclemark at v0.171.0:
// Mark returns nothing, L317; a MarkActive error, a *WaitError included, goes
// to fail and the loop continues, L374-376; Client.Launch then proceeds,
// pkg/aws/client.go L676-677). A table the identity was refused is not asked
// about again; a refusal of one table (an SCP that denies us-east-1, say) does
// not stop the marks in another. The wait is bounded for the whole mark, region
// and global together, at 10 minutes. A successful mark stands in for the next
// one in the same scope for an hour, and concurrent marks of one scope (a
// sweep's members) share one attempt. A wait is logged once it passes 30 s.
//
// Nothing is marked in spore.host's own infra account (966362334030): no idle
// teardown runs there, and a mark would only leave a lifecycle table beside the
// live service. Outside the aws partition (GovCloud, China, ISO) the global
// scope is not marked: its table is in us-east-1, which those credentials
// cannot reach. Regional scopes are marked as anywhere else.
//
// The constants and decisions here are held to Go spawn's by
// src/aws/testdata/lifecyclemark.spawn-v*.json (scripts/gen-lifecycle-fixtures.sh).

import type {
  CreateTableCommandInput,
  DeleteItemCommandInput,
  DescribeTableCommandInput,
  TransactWriteItemsCommandInput,
} from "@aws-sdk/client-dynamodb";

import { awsErrorCode } from "../core/errors.js";
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  LifecycleClient,
  abortableSleep,
  NoLeaseClientError,
  SCOPE_GLOBAL,
  TABLE_NAME,
  WaitError,
  type LifecycleApi,
} from "./lifecycle.js";

/** The tool spawn-ts marks: spawn-ts creates what Go spawn creates, and the reaper judges them as one. */
export const TOOL = "spawn";

/** Holds the global scope's item (Go ControlRegion). In the aws partition. */
export const CONTROL_REGION = "us-east-1";

/** How spawn-ts's marks name themselves in the table's tags (Go spawn's CLI uses "spawn-cli"). */
export const OWNER = "spawn-ts";

/** spore.host's infra account, which has no lease (Go footprintspawn.InfraAccountID). */
export const INFRA_ACCOUNT_ID = "966362334030";

/**
 * What an identity needs on the lifecycle table for a mark to work (Go
 * RequiredActions): the transaction's ConditionCheck and Update, CreateTable
 * and TagResource (and DescribeTable) for the first mark in a region, and
 * DeleteItem for a dead closer's sentinel. PutItem because DynamoDB authorizes
 * a transaction per item action, and Go's IAM coverage counts every one a
 * transaction may hold.
 */
export const REQUIRED_ACTIONS: readonly string[] = [
  "dynamodb:ConditionCheckItem",
  "dynamodb:UpdateItem",
  "dynamodb:PutItem",
  "dynamodb:DeleteItem",
  "dynamodb:DescribeTable",
  "dynamodb:CreateTable",
  "dynamodb:TagResource",
];

/** The resource REQUIRED_ACTIONS are needed on (Go TableARNPattern). */
export const TABLE_ARN_PATTERN = `arn:aws:dynamodb:*:*:table/${TABLE_NAME}`;

/** The policy Go spawn's `spawn setup-account` creates to grant them (Go UserPolicy). */
export const USER_POLICY = "spore-host/spawn-user-lifecycle";

/** How long a successful mark stands in for the next in the same scope (Go cacheFor). */
export const CACHE_FOR_MS = 60 * 60_000;

/** How long a mark waits before it says so (Go waitNotice). */
export const WAIT_NOTICE_MS = 30_000;

/** How long one DynamoDB request may take before it is abandoned. */
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * The aws partition's region pattern, as the SDK's endpoint rules give it (Go
 * awsPartitionRegion). GovCloud, China, the ISO partitions and the European
 * Sovereign Cloud do not match.
 */
const AWS_PARTITION_REGION = /^(us|eu|ap|sa|ca|me|af|il|mx)-\w+-\d+$/;

/**
 * Whether credentials used in region can reach the control region's table,
 * which holds the global scope: whether region is in the aws partition (Go
 * GlobalReachable). An empty region counts as reachable.
 */
export function globalReachable(region: string): boolean {
  return region === "" || AWS_PARTITION_REGION.test(region);
}

/**
 * For one mark, whether the global scope's table can be reached (Go
 * globalReachable): from cfgRegion when it is set, else from the mark's
 * regional scopes, else from the caller's ARN partition, else it is tried.
 */
export function globalReachableFor(cfgRegion: string, scopes: readonly string[], arnPartition: string): boolean {
  if (cfgRegion !== "") return globalReachable(cfgRegion);
  for (const s of scopes) if (s !== "" && s !== SCOPE_GLOBAL) return globalReachable(s);
  if (arnPartition !== "") return arnPartition === "aws";
  return true;
}

/** The partition of an ARN ("aws-us-gov" in arn:aws-us-gov:sts::…), or "" when it is not one (Go arnPartition). */
export function arnPartition(arn: string): string {
  const parts = arn.split(":");
  return parts.length >= 6 && parts[0] === "arn" ? parts[1] : "";
}

/** The region whose table holds scope's item (Go tableRegion). */
export function tableRegion(scope: string): string {
  return scope === SCOPE_GLOBAL ? CONTROL_REGION : scope;
}

/**
 * Whether err means this identity may not use the table at all, rather than a
 * passing failure, so it is not asked again (Go isRefusal): an AWS error whose
 * code names a denial or bad credentials, or any other error whose message
 * says so.
 */
export function isRefusal(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e && depth < 10; e = (e as { cause?: unknown }).cause, depth++) {
    const code = awsErrorCode(e);
    if (code !== undefined) {
      return ["AccessDenied", "UnrecognizedClient", "InvalidClientTokenId", "ExpiredToken"].some((c) => code.includes(c));
    }
  }
  const s = err instanceof Error ? err.message : String(err);
  return s.includes("AccessDenied") || s.includes("not authorized");
}

/** Where the lease's lines go. `console` is one. */
export interface LeaseLogger {
  debug?(message: string): void;
  info?(message: string): void;
  warn(message: string): void;
}

/**
 * EC2Provider's default logger: warnings to `console.warn` (stderr under
 * Node), debug and info dropped, so a Node consumer's stdout (JSON, an MCP
 * stream) gets nothing from the lease.
 */
export const DEFAULT_LEASE_LOGGER: LeaseLogger = { warn: (message) => console.warn(message) };

/**
 * The lease client for a region, or undefined for none: then nothing is
 * marked, silently, for the rest of the marker's life.
 */
export type LeaseClientFactory = (region: string) => LifecycleApi | undefined | Promise<LifecycleApi | undefined>;

/** Who a mark's credentials belong to. */
export interface LeaseCaller {
  /** The account, from sts:GetCallerIdentity (or the federation that issued the credentials). */
  accountId: string;
  /** The partition of the caller's ARN, "" when unknown. */
  partition: string;
}

export interface LifecycleMarkerOptions {
  factory: LeaseClientFactory;
  logger?: LeaseLogger;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** One scope's mark in flight, shared by every caller that needs it. */
interface Shared {
  done: Promise<void>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
}

/**
 * What a failed mark was. Each kind is logged once per table region, so a
 * later failure of another kind (a refusal after a timeout, say) is never
 * silent.
 */
type FailureKind = "refusal" | "teardown" | "closing" | "wait" | "other";

/** The scope as a reader knows it. */
function where(scope: string): string {
  return scope === SCOPE_GLOBAL ? `the global scope (${CONTROL_REGION})` : scope;
}

/** What a wait is for, from LifecycleClient's `why`. */
function waitingFor(why: string | undefined, scope: string): string {
  switch (why) {
    case "lease":
      return `a teardown that holds spawn's lifecycle lease in ${where(scope)}`;
    case "sentinel":
      return `a teardown that is deleting the lifecycle table for ${where(scope)}`;
    case "table CREATING":
      return `the new lifecycle table for ${where(scope)} to be created`;
    case "table DELETING":
      return `the lifecycle table for ${where(scope)} to finish deleting`;
    case "conflict":
      return `other writes to spawn's lifecycle item for ${where(scope)}`;
    default:
      return `the lifecycle table for ${where(scope)}`;
  }
}

/** What a teardown in scope could delete that a spawn-ts launch uses. */
function atRisk(scope: string): string {
  return scope === SCOPE_GLOBAL
    ? "the IAM instance profile this launch runs on"
    : `spawn's resources in ${scope} that this launch uses, such as a spawn key pair`;
}

/**
 * The marking state of one set of credentials (Go's marker; spawn-ts keeps one
 * per EC2Provider, whose credentials are fixed).
 */
export class LifecycleMarker {
  private readonly factory: LeaseClientFactory;
  private readonly logger?: LeaseLogger;
  private readonly now: () => number;
  private readonly sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** The tables (by region) the identity was refused: none is asked again. */
  private readonly refused = new Set<string>();
  /** No table is asked: there is no client to mark with. */
  private refusedAll = false;
  /** The failures logged, by kind and table region. */
  private readonly logged = new Set<string>();
  private loggedGlobal = false;
  /** How long the scope's mark in flight has slept, for the 30 s notice. */
  private readonly waiting = new Map<string, number>();
  private readonly marked = new Map<string, number>();
  private readonly inflight = new Map<string, Shared>();
  private readonly apis = new Map<string, Promise<LifecycleApi | undefined>>();

  constructor(o: LifecycleMarkerOptions) {
    this.factory = o.factory;
    this.logger = o.logger;
    this.now = o.now ?? Date.now;
    this.sleepFn = o.sleep;
  }

  /**
   * Records that spawn is about to create resources in each scope (a region,
   * or "global") of the caller's account. Call it before creating, then create.
   * It never rejects. It waits only while something blocks the mark (a
   * teardown's lease, the table changing), and for no more than 10 minutes in
   * all, whatever the number of scopes: each scope gets what the ones before
   * it left. When signal aborts it stops waiting and resolves; the caller
   * decides whether to create.
   */
  async mark(caller: LeaseCaller, cfgRegion: string, scopes: readonly string[], signal?: AbortSignal): Promise<void> {
    try {
      await this.markScopes(caller, cfgRegion, scopes, signal);
    } catch {
      // Never a failed launch, whatever failed.
    }
  }

  private async markScopes(caller: LeaseCaller, cfgRegion: string, scopes: readonly string[], signal?: AbortSignal): Promise<void> {
    if (scopes.length === 0 || this.refusedAll || signal?.aborted) return;
    const now = this.now();
    let todo = scopes.filter((s) => {
      if (s === "" || this.refused.has(tableRegion(s))) return false;
      const at = this.marked.get(s);
      return at === undefined || now - at >= CACHE_FOR_MS;
    });
    if (todo.length === 0) return;
    if (caller.accountId === INFRA_ACCOUNT_ID) return;
    if (!globalReachableFor(cfgRegion, scopes, caller.partition)) {
      todo = this.withoutGlobal(todo, cfgRegion, scopes);
      if (todo.length === 0) return;
    }
    // One budget for the whole mark. Go gives each scope its own 10 minutes;
    // a launch that waits twenty is one nobody waits for.
    const deadline = now + DEFAULT_WAIT_TIMEOUT_MS;
    for (const s of todo) {
      if (signal?.aborted) return;
      // Refused earlier in this mark: a region's scope and global share us-east-1.
      if (this.refusedAll || this.refused.has(tableRegion(s))) continue;
      try {
        await this.markShared(s, deadline, signal);
      } catch {
        // One scope's failure never skips the next.
      }
    }
  }

  /**
   * Marks scope, or joins the mark of it already in flight. Leaves it when
   * signal aborts; a caller that joined another's mark also leaves at its own
   * deadline (that mark, bounded by its own, goes on for the others).
   */
  private async markShared(scope: string, deadline: number, signal?: AbortSignal): Promise<void> {
    let sh = this.inflight.get(scope);
    const joined = sh !== undefined;
    if (!sh) {
      const controller = new AbortController();
      const shared: Shared = { controller, waiters: 0, settled: false, done: Promise.resolve() };
      shared.done = this.markOnce(scope, deadline, controller.signal).finally(() => {
        shared.settled = true;
        if (this.inflight.get(scope) === shared) this.inflight.delete(scope);
      });
      this.inflight.set(scope, shared);
      sh = shared;
    }
    sh.waiters++;
    try {
      await settledOr(sh.done, signal, joined ? Math.max(0, deadline - this.now()) : undefined);
    } finally {
      // The last caller to abort a mark still in flight stops it.
      if (--sh.waiters === 0 && !sh.settled && signal?.aborted) {
        sh.controller.abort(signal.reason);
        if (this.inflight.get(scope) === sh) this.inflight.delete(scope);
      }
    }
  }

  private async markOnce(scope: string, deadline: number, signal: AbortSignal): Promise<void> {
    this.waiting.delete(scope);
    const c = new LifecycleClient({
      api: (region) => this.api(region),
      controlRegion: CONTROL_REGION,
      owner: OWNER,
      now: this.now,
      // What is left of the mark's budget; a scope with none left still gets
      // its one attempt.
      waitTimeoutMs: Math.max(1, deadline - this.now()),
      sleep: (ms, sig, why) => this.sleep(scope, deadline, ms, sig, why),
    });
    try {
      await c.markActive(TOOL, scope, signal);
      this.marked.set(scope, this.now());
    } catch (err) {
      // An abort is the callers leaving, not the lease failing.
      if (!signal.aborted) this.fail(scope, err, this.waiting.get(scope) ?? 0);
    } finally {
      this.waiting.delete(scope);
    }
  }

  /** The region's client, made once (a factory that failed, say a chunk that didn't load, is asked again next time). */
  private api(region: string): Promise<LifecycleApi | undefined> {
    let p = this.apis.get(region);
    if (!p) {
      const made = Promise.resolve().then(() => this.factory(region));
      made.catch(() => {
        if (this.apis.get(region) === made) this.apis.delete(region);
      });
      this.apis.set(region, made);
      p = made;
    }
    return p;
  }

  /** Drops the global scope from todo, logging the first time why. */
  private withoutGlobal(todo: string[], cfgRegion: string, scopes: readonly string[]): string[] {
    const out = todo.filter((s) => s !== SCOPE_GLOBAL);
    if (out.length !== todo.length && !this.loggedGlobal) {
      this.loggedGlobal = true;
      this.log(
        "debug",
        `lifecyclemark: not marking the global scope: its table is in ${CONTROL_REGION}, outside these credentials' ` +
          `partition (region ${JSON.stringify(cfgRegion)}, scopes ${JSON.stringify(scopes)})`,
      );
    }
    return out;
  }

  /**
   * MarkActive's sleep, while the table is created or deleted (seconds) or a
   * teardown holds the lease (minutes). The wait is logged at debug when it
   * starts, and as a warning once this scope's mark has waited 30 s, worded by
   * what it waits for. No sleep runs past the mark's deadline: the attempt
   * after it gives up, naming its blocker.
   */
  private async sleep(scope: string, deadline: number, ms: number, signal?: AbortSignal, why?: string): Promise<void> {
    const d = Math.min(ms, Math.max(0, deadline - this.now()));
    const before = this.waiting.get(scope) ?? 0;
    this.waiting.set(scope, before + d);
    if (before === 0) this.log("debug", `lifecyclemark: waiting for ${waitingFor(why, scope)}`);
    if (before < WAIT_NOTICE_MS && before + d >= WAIT_NOTICE_MS) {
      this.log(
        "warn",
        `waiting for ${waitingFor(why, scope)} before launching (up to ${DEFAULT_WAIT_TIMEOUT_MS / 60_000} minutes in all)...`,
      );
    }
    return (this.sleepFn ?? abortableSleep)(d, signal);
  }

  /**
   * Records a failed mark of scope: no more marks of its table after a
   * refusal (other tables are still marked), and one line per kind of failure
   * and table region. The launch goes on whatever the kind, as Go's does
   * (pkg/lifecyclemark: fail, then continue).
   */
  private fail(scope: string, err: unknown, sleptMs: number): void {
    if (err instanceof NoLeaseClientError) {
      this.refusedAll = true;
      return;
    }
    const region = tableRegion(scope);
    const refusal = isRefusal(err);
    if (refusal) this.refused.add(region);
    const kind: FailureKind = refusal
      ? "refusal"
      : err instanceof WaitError
        ? err.blocker === "lease"
          ? "teardown"
          : err.blocker === "sentinel"
            ? "closing"
            : "wait"
        : "other";
    const key = `${kind} ${region}`;
    if (this.logged.has(key)) return;
    this.logged.add(key);
    this.log("warn", failureLine(kind, scope, err, sleptMs));
  }

  /** A line to the logger; a logger that throws loses the line, never the mark. */
  private log(level: "debug" | "warn", message: string): void {
    try {
      if (level === "warn") this.logger?.warn(message);
      else this.logger?.debug?.(message);
    } catch {
      // The lease never fails a launch, its logger included.
    }
  }
}

/** The one line for a failed mark of scope, by kind; sleptMs is how long this mark waited. */
function failureLine(kind: FailureKind, scope: string, err: unknown, sleptMs: number): string {
  const msg = err instanceof Error ? err.message : String(err);
  const table = `DynamoDB table ${TABLE_NAME} in ${tableRegion(scope)}`;
  switch (kind) {
    case "refusal":
      return (
        `lifecyclemark: could not mark spawn active in ${where(scope)} in the shared-account lifecycle lease (${table}): ` +
        `${msg}. This identity may not use the lease, so its launches are not recorded there: the launch goes on, not ` +
        "fenced from a teardown, and unless another identity marks the scope the idle teardown treats it as lease " +
        `unavailable and never tears it down for idleness. It needs ${REQUIRED_ACTIONS.join(", ")} on ` +
        `${TABLE_ARN_PATTERN}, which the policy ${USER_POLICY} grants (Go spawn's \`spawn setup-account\` creates it; ` +
        "an administrator attaches it to this identity's group or role)."
      );
    case "teardown": {
      const w = err as WaitError;
      const holder = w.owner ? ` (${w.owner}, heartbeat ${w.heartbeat ?? "unknown"})` : "";
      return (
        `lifecyclemark: a teardown is running in ${where(scope)} right now: it holds spawn's lifecycle lease${holder}` +
        `${waited(sleptMs)}. The launch goes on without the lease, so nothing fences it from that teardown: until the ` +
        `teardown's activity re-check sees this instance, it may delete ${atRisk(scope)}. (${table})`
      );
    }
    case "closing":
      return (
        `lifecyclemark: a teardown is deleting the lifecycle table for ${where(scope)} right now${waited(sleptMs)}. ` +
        `The launch goes on unmarked and not fenced from that teardown, which may delete ${atRisk(scope)}. (${table})`
      );
    case "wait":
      return (
        `lifecyclemark: gave up marking spawn active in ${where(scope)}: ${msg}. The launch goes on unmarked and not ` +
        `fenced from a teardown; the next launch tries again. (${table})`
      );
    case "other":
      return (
        `lifecyclemark: could not mark spawn active in ${where(scope)}: ${msg}. The launch goes on unmarked and not ` +
        `fenced from a teardown; the next launch tries again. (${table})`
      );
  }
}

/** How long the mark waited on its blocker, as a clause. */
function waited(sleptMs: number): string {
  return sleptMs >= 1000
    ? `, through all of the ${Math.round(sleptMs / 1000)}s this launch waited`
    : ", and this launch's wait was already spent on another scope";
}

/**
 * Resolves when p settles, as soon as signal aborts, or after timeoutMs (when
 * given), whichever is first.
 */
function settledOr(p: Promise<void>, signal?: AbortSignal, timeoutMs?: number): Promise<void> {
  if (!signal && timeoutMs === undefined) return p.then(
    () => undefined,
    () => undefined,
  );
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      signal?.removeEventListener("abort", done);
      if (t !== undefined) clearTimeout(t);
      resolve();
    };
    signal?.addEventListener("abort", done, { once: true });
    if (timeoutMs !== undefined) t = setTimeout(done, timeoutMs);
    p.then(done, done);
  });
}

/** Static credentials, as EC2ProviderOptions holds them. */
export interface LeaseCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

/**
 * The lease clients for one set of credentials: a DynamoDBClient per region,
 * with @aws-sdk/client-dynamodb imported only when the first mark needs it, so
 * a page that never launches on AWS never loads it.
 */
export function sdkLeaseClients(credentials: LeaseCredentials): LeaseClientFactory {
  return async (region) => {
    const m = await import("@aws-sdk/client-dynamodb");
    const client = new m.DynamoDBClient({
      region,
      credentials,
      // A request that hangs must not hold the launch: a timeout is a failure
      // like any other, and the launch goes on.
      requestHandler: { requestTimeout: REQUEST_TIMEOUT_MS },
    });
    const opts = (signal?: AbortSignal) => (signal ? { abortSignal: signal } : undefined);
    return {
      transactWriteItems: (input: TransactWriteItemsCommandInput, signal?: AbortSignal) =>
        client.send(new m.TransactWriteItemsCommand(input), opts(signal)),
      describeTable: (input: DescribeTableCommandInput, signal?: AbortSignal) =>
        client.send(new m.DescribeTableCommand(input), opts(signal)),
      createTable: (input: CreateTableCommandInput, signal?: AbortSignal) =>
        client.send(new m.CreateTableCommand(input), opts(signal)),
      deleteItem: (input: DeleteItemCommandInput, signal?: AbortSignal) =>
        client.send(new m.DeleteItemCommand(input), opts(signal)),
    };
  };
}

/** What builds an EC2Provider's lease clients; replaced only by tests (overrideLeaseClients). */
let leaseClientsFor: (credentials: LeaseCredentials) => LeaseClientFactory = sdkLeaseClients;

/** The lease clients for an EC2Provider's credentials. */
export function leaseClients(credentials: LeaseCredentials): LeaseClientFactory {
  return leaseClientsFor(credentials);
}

/**
 * Replaces how EC2Providers build their lease clients, for a test (Go's
 * lifecyclemark.Override): the test suite's setup makes every provider's
 * factory return none, so no test reaches DynamoDB through a mark it did not
 * ask for. `undefined` restores the SDK. Returns the function that restores the
 * previous one. A provider keeps the factory it was constructed with.
 */
export function overrideLeaseClients(f: ((credentials: LeaseCredentials) => LeaseClientFactory) | undefined): () => void {
  const saved = leaseClientsFor;
  leaseClientsFor = f ?? sdkLeaseClients;
  return () => {
    leaseClientsFor = saved;
  };
}
