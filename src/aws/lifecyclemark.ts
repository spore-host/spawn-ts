// spawn-ts's creator half of the shared-account lifecycle lease: a port of Go
// spawn's pkg/lifecyclemark (spawn v0.171.0) over src/aws/lifecycle.ts (libs
// lifecycle's MarkActive). spore-host/spawn-ts#143, part of leave-no-trace
// (spore-host/spore-host#752).
//
// Every spawn-ts path that creates something an idle teardown could later
// delete calls mark first. Today that is one path, EC2Provider.launch, whose one
// create is RunInstances. It marks the launch region and the global scope (the
// instance runs on an IAM instance profile, a global resource the global
// teardown would delete), as Go spawn's launch does (Client.Launch marks the
// region, SetupSporedIAMRole the global scope). Until spawn-ts marked, every
// region stayed "lease unavailable" for an account only spawn-ts launched in,
// so the idle teardown never fired there, and a teardown already holding the
// lease was not fenced by a spawn-ts launch (spore-host/spawn#1657).
//
// # A launch never fails because of the lease
//
// mark never rejects. Whatever goes wrong (the identity may not use the table,
// DynamoDB is throttling, a teardown holds the lease past the 10 minute wait,
// the network is down), it logs one line through the logger, once per marker
// (one per EC2Provider: its credentials are fixed), and the launch goes on. A
// table the identity was refused is not asked about again; a refusal of one
// table (an SCP that denies us-east-1, say) does not stop the marks in another.
// A successful mark stands in for the next one in the same scope for an hour,
// and concurrent marks of one scope (a sweep's members) share one attempt. A
// long wait is logged once it passes 30 s.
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
  private logged = false;
  private loggedGlobal = false;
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
   * It never rejects. When signal aborts it stops waiting and resolves; the
   * caller decides whether to create.
   */
  async mark(caller: LeaseCaller, cfgRegion: string, scopes: readonly string[], signal?: AbortSignal): Promise<void> {
    try {
      await this.markScopes(caller, cfgRegion, scopes, signal);
    } catch {
      // Never a failed launch, whatever failed (a logger that throws included).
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
    for (const s of todo) {
      if (signal?.aborted) return;
      // Refused earlier in this mark: a region's scope and global share us-east-1.
      if (this.refusedAll || this.refused.has(tableRegion(s))) continue;
      await this.markShared(s, signal);
    }
  }

  /** Marks scope, or joins the mark of it already in flight. Leaves it when signal aborts. */
  private async markShared(scope: string, signal?: AbortSignal): Promise<void> {
    let sh = this.inflight.get(scope);
    if (!sh) {
      const controller = new AbortController();
      const shared: Shared = { controller, waiters: 0, settled: false, done: Promise.resolve() };
      shared.done = this.markOnce(scope, controller.signal).finally(() => {
        shared.settled = true;
        if (this.inflight.get(scope) === shared) this.inflight.delete(scope);
      });
      this.inflight.set(scope, shared);
      sh = shared;
    }
    sh.waiters++;
    try {
      await untilAborted(sh.done, signal);
    } finally {
      // The last caller to leave a mark still in flight stops it.
      if (--sh.waiters === 0 && !sh.settled) {
        sh.controller.abort(signal?.reason);
        if (this.inflight.get(scope) === sh) this.inflight.delete(scope);
      }
    }
  }

  private async markOnce(scope: string, signal: AbortSignal): Promise<void> {
    const c = new LifecycleClient({
      api: (region) => this.api(region),
      controlRegion: CONTROL_REGION,
      owner: OWNER,
      now: this.now,
      sleep: (ms, sig) => this.sleep(scope, ms, sig),
    });
    try {
      await c.markActive(TOOL, scope, signal);
      this.marked.set(scope, this.now());
    } catch (err) {
      if (signal.aborted) return; // the callers left; that is not the lease failing
      this.fail(tableRegion(scope), err);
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
      this.logger?.debug?.(
        `lifecyclemark: not marking the global scope: its table is in ${CONTROL_REGION}, outside these credentials' ` +
          `partition (region ${JSON.stringify(cfgRegion)}, scopes ${JSON.stringify(scopes)})`,
      );
    }
    return out;
  }

  /**
   * MarkActive's sleep. It waits while the table is created (seconds, on a
   * region's first mark) or a teardown holds the lease (up to 10 minutes): the
   * wait is logged at debug at once, and as a warning once it passes 30 s.
   */
  private async sleep(what: string, ms: number, signal?: AbortSignal): Promise<void> {
    const before = this.waiting.get(what) ?? 0;
    this.waiting.set(what, before + ms);
    if (before === 0) {
      this.logger?.debug?.(
        `lifecyclemark: waiting on the ${TABLE_NAME} table for ${what} (being created, or a teardown holds the lease)`,
      );
    }
    if (before < WAIT_NOTICE_MS && before + ms >= WAIT_NOTICE_MS) {
      this.logger?.warn(
        `waiting for spawn's teardown lease in ${what} (a teardown holds it; up to ${DEFAULT_WAIT_TIMEOUT_MS / 60_000} minutes)...`,
      );
    }
    if (this.sleepFn) return this.sleepFn(ms, signal);
    return abortableSleep(ms, signal);
  }

  /**
   * Records a failed mark of region's table: no more marks of that table after
   * a refusal (other tables are still marked), and one log line per marker.
   */
  private fail(region: string, err: unknown): void {
    if (err instanceof NoLeaseClientError) {
      this.refusedAll = true;
      return;
    }
    if (isRefusal(err)) this.refused.add(region);
    if (this.logged) return;
    this.logged = true;
    this.logger?.warn(
      `lifecyclemark: could not mark spawn active in the shared-account lifecycle lease (DynamoDB table ${TABLE_NAME}): ` +
        `${err instanceof Error ? err.message : String(err)}. The launch goes on; the idle teardown treats this ` +
        "account's lease as unavailable and never tears it down for idleness. It needs " +
        `${REQUIRED_ACTIONS.join(", ")} on ${TABLE_ARN_PATTERN}, which the policy ${USER_POLICY} grants ` +
        "(Go spawn's `spawn setup-account` creates it; an administrator attaches it to this identity's group or role).",
    );
  }
}

/** Resolves when p settles, or as soon as signal aborts. */
function untilAborted(p: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return p;
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    const done = () => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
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
