// spawn-ts's creator half of the shared-account lifecycle lease: a port of Go
// spawn's pkg/lifecyclemark (spawn v0.181.0) over src/aws/lifecycle.ts (libs
// lifecycle's MarkActive). spore-host/spawn-ts#143, #150 and #153, part of
// leave-no-trace (spore-host/spore-host#752).
//
// Every spawn-ts path that creates something an idle teardown could later
// delete calls mark first. Today that is one path, EC2Provider.launch, whose one
// create is RunInstances. It marks what Go's launch marks (LaunchScopes,
// spawn#1743): the launch region, and the global scope when the instance runs
// on spawn's IAM, an instance profile whose name is one Go's teardown may
// delete (spored-instance-profile, spawn-instance-*). A profile that is not
// spawn's marks only the region: the global teardown never deletes it, so the
// global lease would fence nothing, and the launch would only wait on, and be
// refused by, a teardown that cannot touch what it uses. Until spawn-ts marked,
// every region stayed "lease unavailable" for an account only spawn-ts launched
// in, so the idle teardown never fired there, and a teardown already holding
// the lease was not fenced by a spawn-ts launch (spore-host/spawn#1657).
//
// # A launch fails because of the lease only while a teardown runs
//
// mark rejects in one case only: a teardown is running in a scope it marks. It
// holds the scope's lease, or is deleting the scope's table (its closing
// sentinel), all through the wait. mark then rejects with a
// TeardownRunningError (Go ErrTeardownRunning, spawn#1726), at the first such
// scope, and marks no more; EC2Provider.launch does not send RunInstances, as
// the teardown may delete what the launch uses. A scope whose wait ran out on
// a teardown is not waited for again by the same marker: a later mark of it
// fails at once with the same error while a teardown is still in the way, and
// marks as usual (waits included) once none is.
//
// Whatever else goes wrong (the identity may not use the table, DynamoDB is
// throttling or cannot be reached, the wait ran out on anything else), mark
// resolves and the launch goes on, as Go's does. It logs one line through the
// logger, once per kind of failure and table region per marker (one marker per
// EC2Provider: its credentials are fixed). A table the identity was refused is
// not asked about again by that marker; a refusal of one table (an SCP that
// denies us-east-1, say) does not stop the marks in another. Credentials AWS
// rejects outright (expired, or a request not signed as their key signs:
// PARTITION_WIDE_REJECTIONS) are not asked about again at any table of that
// partition, which would reject them as well, and still are at another
// partition's, which never knew them (spawn#1682). Credentials one region does
// not know (REGION_REJECTIONS: an opt-in region the account has not enabled, a
// global-STS session token in an opt-in region, another partition's keys) are
// refused by that table alone, as a refusal is. Each call to a
// table is bounded at 5 s (Go callTimeout), and a table that could not be
// reached in it, or at all (a DNS or connection failure), is not asked about
// again for 10 minutes (Go unreachableFor, spawn#1743). Unlike a refusal, that
// may pass, so a long-lived page tries the table again once the window is
// over, and pays the 5 s at most once per window. The wait
// is bounded for the whole mark, region and global together, at 10 minutes. A
// successful mark stands in for the next one in the same scope for an hour,
// and concurrent marks of one scope (a sweep's members) share one attempt. A
// wait is logged once it passes 30 s.
//
// Nothing is marked in spore.host's own infra account (966362334030): no idle
// teardown runs there, and a mark would only leave a lifecycle table beside the
// live service. Outside the aws partition (GovCloud, China, ISO) the global
// scope is not marked: its table is in us-east-1, which those credentials
// cannot reach. The partition is read from the caller's ARN first, as the
// credentials' own (globalReachableFor). Regional scopes are marked as
// anywhere else.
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

/**
 * How long each call a mark makes to a lease table may take, the SDK's retries
 * inside it (Go callTimeout). A call past it is abandoned, and its table counts
 * as unreachable (UNREACHABLE_FOR_MS). A reachable table answers in well under
 * a second.
 */
export const CALL_TIMEOUT_MS = 5_000;

/**
 * How long a table a mark could not reach is not asked about again (Go
 * unreachableFor). A refusal is the identity's IAM and lasts the marker's
 * life; this may pass, so a long-lived page tries the table again once it is
 * over, and pays CALL_TIMEOUT_MS at most once per window.
 */
export const UNREACHABLE_FOR_MS = 10 * 60_000;

/**
 * The instance profiles Go spawn's teardown may delete (footprintspawn.Patterns,
 * for AWS::IAM::InstanceProfile): the shared spored-instance-profile and the
 * spawn-instance-* family (per-task, pool and nested profiles).
 */
export const SPAWN_INSTANCE_PROFILE = /^(?:spawn-instance-.+|spored-instance-profile)$/;

/**
 * Whether an instance profile is one Go spawn's teardown may delete (Go
 * UsesSpawnIAM): its name matches SPAWN_INSTANCE_PROFILE, without case (IAM
 * names are unique regardless of case, so a profile named in another case can
 * only be spawn's). spawn-ts takes a profile ARN as well as a name; an ARN is
 * judged by its name, the last segment of its path.
 */
export function usesSpawnIAM(profile: string | undefined): boolean {
  if (!profile) return false;
  const name = profile.startsWith("arn:") ? profile.slice(profile.lastIndexOf("/") + 1) : profile;
  return SPAWN_INSTANCE_PROFILE.test(name.toLowerCase());
}

/**
 * What a launch in region, of an instance with the instance profile profile,
 * marks before RunInstances (Go LaunchScopes, spawn#1743): region, and the
 * global scope when the profile is spawn's (usesSpawnIAM). The global lease then
 * fences every launch that runs on spawn's IAM, so a global teardown never
 * deletes a profile a launch is about to hand to an instance. A profile that is
 * not spawn's, or none, marks only region: the global teardown never deletes
 * it, and the launch would only wait on, and be refused by, a teardown that
 * cannot touch what it uses.
 */
export function launchScopes(region: string, profile: string | undefined): string[] {
  return usesSpawnIAM(profile) ? [region, SCOPE_GLOBAL] : [region];
}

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
 * globalReachable, spawn#1682): from the caller's ARN partition when it is
 * known, else from cfgRegion when it is set, else from the mark's regional
 * scopes, else it is tried. The ARN comes first because it is the
 * credentials' own; a region says only where a call is signed for.
 */
export function globalReachableFor(cfgRegion: string, scopes: readonly string[], arnPartition: string): boolean {
  if (arnPartition !== "") return arnPartition === "aws";
  if (cfgRegion !== "") return globalReachable(cfgRegion);
  for (const s of scopes) if (s !== "" && s !== SCOPE_GLOBAL) return globalReachable(s);
  return true;
}

/**
 * The partitions' region patterns, as the SDK's endpoint rules give them (Go
 * partitions): AWS_PARTITION_REGION, and the rest.
 */
const PARTITIONS: readonly { id: string; region: RegExp }[] = [
  { id: "aws", region: AWS_PARTITION_REGION },
  { id: "aws-cn", region: /^cn-\w+-\d+$/ },
  { id: "aws-eusc", region: /^eusc-(de)-\w+-\d+$/ },
  { id: "aws-iso", region: /^us-iso-\w+-\d+$/ },
  { id: "aws-iso-b", region: /^us-isob-\w+-\d+$/ },
  { id: "aws-iso-e", region: /^eu-isoe-\w+-\d+$/ },
  { id: "aws-iso-f", region: /^us-isof-\w+-\d+$/ },
  { id: "aws-us-gov", region: /^us-gov-\w+-\d+$/ },
];

/**
 * The partition region is in, by its name ("aws-us-gov" for us-gov-west-1),
 * or "" when its name matches no partition's pattern (Go partitionOf).
 */
export function partitionOf(region: string): string {
  return PARTITIONS.find((p) => p.region.test(region))?.id ?? "";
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

/** The code of the first AWS error among err and its causes (Go errors.As to a smithy.APIError), if any. */
function apiErrorCode(err: unknown): string | undefined {
  for (let e: unknown = err, depth = 0; e && depth < 10; e = (e as { cause?: unknown }).cause, depth++) {
    const code = awsErrorCode(e);
    if (code !== undefined) return code;
  }
  return undefined;
}

/**
 * The error codes with which AWS rejects a request's credentials, rather than
 * refusing the identity an action, that reach every table of the partition (Go
 * partitionWideRejections, spawn#1682): the session has expired
 * (ExpiredToken), or the request's signature is not one its key makes
 * (InvalidSignature, IncompleteSignature) or is missing
 * (MissingAuthenticationToken). Each is matched within the code, so the
 * Exception-suffixed form DynamoDB answers with counts.
 */
export const PARTITION_WIDE_REJECTIONS: readonly string[] = [
  "ExpiredToken",
  "InvalidSignature",
  "IncompleteSignature",
  "MissingAuthenticationToken",
];

/**
 * The credential rejections that say nothing of any region but the one that
 * answers (Go regionRejections): the access key or session token is not known
 * there (UnrecognizedClient, as DynamoDB says it; InvalidClientTokenId, as STS
 * and the query APIs do). Keys that work in us-east-1 get it from an opt-in
 * region the account has not enabled, a session token from the global STS
 * endpoint gets it in an enabled opt-in region, and GovCloud keys get it from
 * us-east-1. Taking one for the whole partition would leave the rest of that
 * mark, and every later one, unfenced.
 */
export const REGION_REJECTIONS: readonly string[] = ["UnrecognizedClient", "InvalidClientTokenId"];

/** A rejection of a request's credentials: its code, and whether it reaches every table of the partition. */
export interface CredentialRejection {
  code: string;
  partitionWide: boolean;
}

/**
 * The rejection of err's credentials, or undefined when err is no such
 * rejection (Go credentialRejection): its code, and whether it reaches every
 * table of the partition (PARTITION_WIDE_REJECTIONS) or only the answering
 * region's (REGION_REJECTIONS). Judged by the first AWS error among err and
 * its causes.
 */
export function credentialRejection(err: unknown): CredentialRejection | undefined {
  const code = apiErrorCode(err);
  if (code === undefined) return undefined;
  if (PARTITION_WIDE_REJECTIONS.some((c) => code.includes(c))) return { code, partitionWide: true };
  if (REGION_REJECTIONS.some((c) => code.includes(c))) return { code, partitionWide: false };
  return undefined;
}

/**
 * Whether err means this identity may not use the table at all, rather than a
 * passing failure, so it is not asked again (Go isRefusal): a rejection of the
 * credentials (credentialRejection), an AWS error whose code names a denial,
 * or any other error whose message says so.
 */
export function isRefusal(err: unknown): boolean {
  if (credentialRejection(err)) return true;
  const code = apiErrorCode(err);
  if (code !== undefined) return code.includes("AccessDenied");
  const s = err instanceof Error ? err.message : String(err);
  return s.includes("AccessDenied") || s.includes("not authorized");
}

/**
 * A lease table a call could not reach (Go unreachableError): the call ran
 * past CALL_TIMEOUT_MS while the mark still wanted it, or the connection could
 * not be made at all (`cause`, the error the client raised).
 */
export class UnreachableError extends Error {
  override readonly name = "UnreachableError";
  override readonly cause: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.cause = cause;
  }
}

/**
 * Node's codes for a connection that could not be made: the DNS lookup failed,
 * or the connect did (Go: a *net.DNSError, or a *net.OpError whose Op is
 * "dial"). A connection that broke once made (ECONNRESET, EPIPE) is not one.
 */
const UNREACHABLE_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_FAIL",
  "EAI_NODATA",
  "EAI_NONAME",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRNOTAVAIL",
]);

/**
 * fetch's TypeError when the request never got an answer, by browser: Chrome,
 * Firefox, Safari, React Native, and Safari offline. A browser gives one error
 * for every network failure, so each counts as the table being unreachable.
 */
const FETCH_FAILED =
  /^(?:failed to fetch|networkerror when attempting to fetch resource|load failed|network request failed|the internet connection appears to be offline)/i;

/** Whether err, or one of its causes, is a connection that could not be made: a failed DNS lookup or connect, or a fetch that never got an answer. */
function isConnectFailure(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e && depth < 10; e = (e as { cause?: unknown }).cause, depth++) {
    const { code, syscall } = e as { code?: unknown; syscall?: unknown };
    if (syscall === "getaddrinfo" || syscall === "connect") return true;
    if (typeof code === "string" && UNREACHABLE_CODES.has(code)) return true;
    if (e instanceof TypeError && FETCH_FAILED.test(e.message)) return true;
  }
  return false;
}

/**
 * A table call's error as an UnreachableError when it is a connection that
 * could not be made (Go unreachable), else err itself. Only a table call's
 * error is judged so: a lazy chunk of the SDK that did not load is not the
 * table being unreachable.
 */
export function asUnreachable(err: unknown): unknown {
  if (err instanceof UnreachableError || !isConnectFailure(err)) return err;
  return new UnreachableError(err instanceof Error ? err.message : String(err), err);
}

/** Whether err, or one of its causes, is an UnreachableError. */
function isUnreachable(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e && depth < 10; e = (e as { cause?: unknown }).cause, depth++) {
    if (e instanceof UnreachableError) return true;
  }
  return false;
}

/** The WaitError among err and its causes, if any. */
function waitErrorIn(err: unknown): WaitError | undefined {
  for (let e: unknown = err, depth = 0; e && depth < 10; e = (e as { cause?: unknown }).cause, depth++) {
    if (e instanceof WaitError) return e;
  }
  return undefined;
}

/** Whether a blocker is a teardown: its lease, or its closing sentinel (Go teardownBlocker's non-empty answers). */
function isTeardownBlocker(blocker: string | undefined): blocker is "lease" | "sentinel" {
  return blocker === "lease" || blocker === "sentinel";
}

/** Whether err is a wait that ran out on a teardown (Go teardownWait). */
function isTeardownWait(err: unknown): boolean {
  return isTeardownBlocker(waitErrorIn(err)?.blocker);
}

/**
 * What a failed mark was (Go failureKind). Each kind is logged once per table
 * region, so a later failure of another kind (a refusal after a timeout, say)
 * is never silent.
 *
 * - rejected: AWS does not accept the credentials (credentialRejection): no
 *   table of the partition is asked again after an outright rejection, and
 *   no more than the one table after a region's own.
 * - refusal: this identity may not use the table (isRefusal, and not rejected).
 * - unreachable: the table could not be reached in CALL_TIMEOUT_MS, or at all.
 * - teardown: a teardown held the scope's lease all through the wait.
 * - closing: a teardown was deleting the scope's table all through the wait.
 * - wait: the wait ran out on anything else (the table changing, contention).
 * - other: throttling, a 5xx, anything else.
 */
export type FailureKind = "rejected" | "refusal" | "unreachable" | "teardown" | "closing" | "wait" | "other";

/** The kind of a failed mark, by its error (Go failureKind). */
export function failureKind(err: unknown): FailureKind {
  if (credentialRejection(err)) return "rejected";
  if (isRefusal(err)) return "refusal";
  if (isUnreachable(err)) return "unreachable";
  const w = waitErrorIn(err);
  if (w?.blocker === "lease") return "teardown";
  if (w?.blocker === "sentinel") return "closing";
  return w ? "wait" : "other";
}

/**
 * What each kind of failed mark does (Go fail): whether the launch is refused,
 * and how long the table is then not asked about (Infinity: for the marker's
 * life; 0: the next mark asks again). An outright rejection of the credentials
 * skips every table of the table's partition, not only its own (fail).
 */
export const FAILURE_EFFECTS: Readonly<Record<FailureKind, { refuses: boolean; skipMs: number }>> = {
  rejected: { refuses: false, skipMs: Infinity },
  refusal: { refuses: false, skipMs: Infinity },
  unreachable: { refuses: false, skipMs: UNREACHABLE_FOR_MS },
  teardown: { refuses: true, skipMs: 0 },
  closing: { refuses: true, skipMs: 0 },
  wait: { refuses: false, skipMs: 0 },
  other: { refuses: false, skipMs: 0 },
};

/**
 * A launch refused because a teardown is running in a scope it marks (Go
 * ErrTeardownRunning, spawn#1726): the teardown holds the scope's lease, or is
 * deleting the scope's lifecycle table, and did all through the mark's wait,
 * or did in an earlier mark by the same provider and still does. The teardown
 * may delete what the launch uses, so the launch creates nothing. Try again
 * once the teardown has finished. SpawnClient rejects with it as the
 * SpawnError code `TeardownRunning`, with this error as its `cause`.
 */
export class TeardownRunningError extends Error {
  override readonly name = "TeardownRunningError";
  /** The scope: the launch region, or "global" (spawn's IAM, whose item is in us-east-1). */
  readonly scope: string;
  /** "lease" while the teardown holds the scope's lease; "sentinel" while it deletes the scope's table. */
  readonly blocker: "lease" | "sentinel";
  /** How long the launch waited on it. */
  readonly waitedMs: number;
  /** The lease's owner, when blocker is "lease" and the mark read it. */
  readonly owner?: string;
  /** The lease's heartbeat, as stored, when blocker is "lease" and the mark read it. */
  readonly heartbeat?: string;
  /** The wait that ran out (a WaitError), when there was one. */
  override readonly cause: unknown;

  constructor(init: {
    scope: string;
    blocker: "lease" | "sentinel";
    waitedMs: number;
    owner?: string;
    heartbeat?: string;
    cause?: unknown;
  }) {
    super(teardownMessage(init));
    this.scope = init.scope;
    this.blocker = init.blocker;
    this.waitedMs = init.waitedMs;
    this.owner = init.owner;
    this.heartbeat = init.heartbeat;
    this.cause = init.cause;
  }
}

/** A TeardownRunningError's message (Go teardownError.Error, for a launch). */
function teardownMessage(e: { scope: string; blocker: string; waitedMs: number; owner?: string; heartbeat?: string }): string {
  const held =
    e.blocker === "sentinel"
      ? "it is deleting spawn's lifecycle table there"
      : `it holds spawn's lifecycle lease${e.owner ? ` (${e.owner}, heartbeat ${e.heartbeat ?? "unknown"})` : ""}`;
  const waited =
    e.waitedMs >= 1000
      ? `, and this launch waited ${Math.round(e.waitedMs / 1000)}s for it`
      : ", and this launch's wait was already spent on another scope";
  return (
    `a teardown is running in ${where(e.scope)}: ${held}${waited}. spawn-ts will not launch while the teardown runs, ` +
    `as it may delete ${atRisk(e.scope)}: try again once it has finished`
  );
}

/**
 * The sleep a mark of a scope a teardown held earlier throws when a teardown
 * is in the way again (Go errNoWait): the earlier refusal stands, and its wait
 * is not made twice. Only a teardown's wait ends so; the table being created,
 * or a write conflict, is waited for as usual.
 */
const NO_WAIT = new Error("lifecyclemark: not waiting again for a teardown that held the lease earlier");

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
  /** Each table call's bound, in real time. Default CALL_TIMEOUT_MS; tests shorten it. */
  callTimeoutMs?: number;
}

/** One scope's mark in flight, shared by every caller that needs it. */
interface Shared {
  /** Its outcome: the refusal when a teardown made it give up, else undefined. Never rejects. */
  done: Promise<TeardownRunningError | undefined>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
  /** What its last wait was for (LifecycleClient's `why`), "" before any. */
  blocker: string;
}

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
  private readonly callTimeoutMs: number;
  /**
   * The tables (by region) the identity was refused, or whose region alone
   * rejected its credentials: none is asked again.
   */
  private readonly refused = new Set<string>();
  /**
   * The partitions in which a table rejected the credentials outright (Go
   * rejected, who|partition: PARTITION_WIDE_REJECTIONS): no table of one is
   * asked again. Another partition's tables still are.
   */
  private readonly rejected = new Set<string>();
  /** No table is asked: there is no client to mark with. */
  private refusedAll = false;
  /** The tables (by region) a mark could not reach, each with when it may be asked again. */
  private readonly unreachable = new Map<string, number>();
  /** The failures logged, by kind and table region. */
  private readonly logged = new Set<string>();
  private loggedGlobal = false;
  /** How long the scope's mark in flight has slept, for the 30 s notice. */
  private readonly waiting = new Map<string, number>();
  private readonly marked = new Map<string, number>();
  /**
   * The scopes a teardown held all through a mark's wait, with the refusal
   * that mark gave. A later mark of one does not wait for a teardown again.
   */
  private readonly held = new Map<string, TeardownRunningError>();
  private readonly inflight = new Map<string, Shared>();
  private readonly apis = new Map<string, Promise<LifecycleApi | undefined>>();

  constructor(o: LifecycleMarkerOptions) {
    this.factory = o.factory;
    this.logger = o.logger;
    this.now = o.now ?? Date.now;
    this.sleepFn = o.sleep;
    this.callTimeoutMs = o.callTimeoutMs ?? CALL_TIMEOUT_MS;
  }

  /**
   * Records that spawn is about to create resources in each scope (a region,
   * or "global") of the caller's account. Call it before creating, then
   * create, unless it rejects.
   *
   * It rejects only while a teardown is running in one of the scopes: with a
   * {@link TeardownRunningError}, at the first such scope (the rest are not
   * marked). The caller must not create. Any other failure is logged, and it
   * resolves. It waits only while something blocks the mark (a teardown's
   * lease, the table changing), and for no more than 10 minutes in all,
   * whatever the number of scopes: each scope gets what the ones before it
   * left. When signal aborts it stops waiting and resolves; the caller decides
   * whether to create.
   */
  async mark(caller: LeaseCaller, cfgRegion: string, scopes: readonly string[], signal?: AbortSignal): Promise<void> {
    let refused: TeardownRunningError | undefined;
    try {
      refused = await this.markScopes(caller, cfgRegion, scopes, signal);
    } catch {
      // Nothing else fails a launch, whatever failed.
    }
    if (refused) throw refused;
  }

  private async markScopes(
    caller: LeaseCaller,
    cfgRegion: string,
    scopes: readonly string[],
    signal?: AbortSignal,
  ): Promise<TeardownRunningError | undefined> {
    if (scopes.length === 0 || this.refusedAll || signal?.aborted) return undefined;
    const now = this.now();
    let todo = scopes.filter((s) => {
      if (s === "" || this.skipped(tableRegion(s), now)) return false;
      const at = this.marked.get(s);
      return at === undefined || now - at >= CACHE_FOR_MS;
    });
    if (todo.length === 0) return undefined;
    if (caller.accountId === INFRA_ACCOUNT_ID) return undefined;
    if (!globalReachableFor(cfgRegion, scopes, caller.partition)) {
      todo = this.withoutGlobal(todo, cfgRegion, scopes);
      if (todo.length === 0) return undefined;
    }
    // One budget for the whole mark. Go gives each scope its own 10 minutes;
    // a launch that waits twenty is one nobody waits for.
    const deadline = now + DEFAULT_WAIT_TIMEOUT_MS;
    for (const s of todo) {
      if (signal?.aborted) return undefined;
      // Refused or unreachable earlier in this mark: a region's scope and
      // global share us-east-1.
      if (this.skipped(tableRegion(s), this.now())) continue;
      let refused: TeardownRunningError | undefined;
      try {
        refused = await this.markShared(s, deadline, signal);
      } catch {
        // One scope's failure never skips the next.
      }
      // A teardown is running there: the launch is refused, and the scopes
      // after it are not marked.
      if (refused) return refused;
    }
    return undefined;
  }

  /**
   * Whether region's table is not to be asked now: refused, in a partition
   * that rejected the credentials, or unreachable within the window (Go
   * isSkipped).
   */
  private skipped(region: string, now: number): boolean {
    return (
      this.refusedAll ||
      this.refused.has(region) ||
      this.rejected.has(partitionOf(region)) ||
      now < (this.unreachable.get(region) ?? -Infinity)
    );
  }

  /**
   * Marks scope, or joins the mark of it already in flight, and resolves to
   * its refusal, if any. Leaves it when signal aborts; a caller that joined
   * another's mark also leaves at its own deadline (that mark, bounded by its
   * own, goes on for the others), and is refused if that mark is then waiting
   * on a teardown, as its own wait would have been.
   */
  private async markShared(scope: string, deadline: number, signal?: AbortSignal): Promise<TeardownRunningError | undefined> {
    let sh = this.inflight.get(scope);
    const joined = sh !== undefined;
    if (!sh) {
      const shared: Shared = {
        controller: new AbortController(),
        waiters: 0,
        settled: false,
        blocker: "",
        done: Promise.resolve(undefined),
      };
      shared.done = this.markOnce(scope, deadline, shared).finally(() => {
        shared.settled = true;
        if (this.inflight.get(scope) === shared) this.inflight.delete(scope);
      });
      this.inflight.set(scope, shared);
      sh = shared;
    }
    sh.waiters++;
    const since = this.now();
    try {
      const out = await settledOr(sh.done, signal, joined ? Math.max(0, deadline - this.now()) : undefined);
      if (out.settled) return out.value;
      if (!signal?.aborted && isTeardownBlocker(sh.blocker)) {
        return new TeardownRunningError({ scope, blocker: sh.blocker, waitedMs: this.now() - since });
      }
      return undefined;
    } finally {
      // The last caller to abort a mark still in flight stops it.
      if (--sh.waiters === 0 && !sh.settled && signal?.aborted) {
        sh.controller.abort(signal.reason);
        if (this.inflight.get(scope) === sh) this.inflight.delete(scope);
      }
    }
  }

  /** One mark of scope, for every caller that shares it (Go mark's loop body). Never rejects. */
  private async markOnce(scope: string, deadline: number, sh: Shared): Promise<TeardownRunningError | undefined> {
    const signal = sh.controller.signal;
    // A teardown held this scope all through an earlier mark's wait: one in
    // the way now ends the mark at once, with that mark's refusal.
    const held = this.held.get(scope);
    this.waiting.delete(scope);
    const c = new LifecycleClient({
      api: (region) => this.api(region),
      controlRegion: CONTROL_REGION,
      owner: OWNER,
      now: this.now,
      // What is left of the mark's budget; a scope with none left still gets
      // its one attempt.
      waitTimeoutMs: Math.max(1, deadline - this.now()),
      sleep: (ms, sig, why) => {
        sh.blocker = why ?? "";
        if (held && isTeardownBlocker(why)) return Promise.reject(NO_WAIT);
        return this.sleep(scope, deadline, ms, sig, why);
      },
    });
    try {
      await c.markActive(TOOL, scope, signal);
      this.marked.set(scope, this.now());
      this.held.delete(scope);
      return undefined;
    } catch (err) {
      // An abort is the callers leaving, not the lease failing.
      if (signal.aborted) return undefined;
      // A teardown is still in the way: the earlier refusal stands.
      if (held && (err === NO_WAIT || isTeardownWait(err))) return held;
      // Not a teardown now (gone, or the error is another): this failure is
      // judged afresh, as any other.
      this.held.delete(scope);
      const refused = this.fail(scope, err, this.waiting.get(scope) ?? 0);
      if (refused) this.held.set(scope, refused);
      return refused;
    } finally {
      this.waiting.delete(scope);
    }
  }

  /**
   * The region's client, made once (a factory that failed, say a chunk that
   * didn't load, is asked again next time), with each call bounded by the
   * call timeout (Go watchAPI).
   */
  private api(region: string): Promise<LifecycleApi | undefined> {
    let p = this.apis.get(region);
    if (!p) {
      const made = Promise.resolve()
        .then(() => this.factory(region))
        .then((a) => (a ? this.bounded(a) : undefined));
      made.catch(() => {
        if (this.apis.get(region) === made) this.apis.delete(region);
      });
      this.apis.set(region, made);
      p = made;
    }
    return p;
  }

  /** api, each call bounded by callTimeoutMs (Go watchAPI). */
  private bounded(api: LifecycleApi): LifecycleApi {
    const ms = this.callTimeoutMs;
    return {
      transactWriteItems: (input, signal) => withinCallTimeout((s) => api.transactWriteItems(input, s), ms, signal),
      describeTable: (input, signal) => withinCallTimeout((s) => api.describeTable(input, s), ms, signal),
      createTable: (input, signal) => withinCallTimeout((s) => api.createTable(input, s), ms, signal),
      deleteItem: (input, signal) => withinCallTimeout((s) => api.deleteItem(input, s), ms, signal),
    };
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
   * Records a failed mark of scope (Go fail), and returns the refusal when a
   * teardown made it give up. No more marks of its table after a refusal or a
   * rejection by its region alone (other tables are still marked), none of
   * any table of its partition after an outright rejection of the credentials
   * (another partition's still are), none for UNREACHABLE_FOR_MS after it
   * could not be reached, and one line per kind of failure and table region.
   * A teardown's refusal reaches the caller as the launch's rejection, so its
   * line is debug; every other kind is a warning, and the launch goes on.
   */
  private fail(scope: string, err: unknown, sleptMs: number): TeardownRunningError | undefined {
    if (err instanceof NoLeaseClientError) {
      this.refusedAll = true;
      return undefined;
    }
    const region = tableRegion(scope);
    const kind = failureKind(err);
    const effect = FAILURE_EFFECTS[kind];
    const partition = partitionOf(region);
    // An outright rejection reaches its partition's tables, never another
    // partition's, which never knew the credentials. A region's own
    // rejection, or an outright one by a table whose region names no
    // partition, is that table's alone, as a refusal is.
    if (kind === "rejected" && credentialRejection(err)?.partitionWide && partition !== "") this.rejected.add(partition);
    else if (effect.skipMs === Infinity) this.refused.add(region);
    else if (effect.skipMs > 0) this.unreachable.set(region, this.now() + effect.skipMs);
    const w = waitErrorIn(err);
    const refused =
      effect.refuses && w && isTeardownBlocker(w.blocker)
        ? new TeardownRunningError({
            scope,
            blocker: w.blocker,
            waitedMs: sleptMs,
            owner: w.owner,
            heartbeat: w.heartbeat,
            cause: err,
          })
        : undefined;
    const key = `${kind} ${region}`;
    if (!this.logged.has(key)) {
      this.logged.add(key);
      this.log(refused ? "debug" : "warn", failureLine(kind, scope, err, sleptMs));
    }
    return refused;
  }

  /** A line to the logger; a logger that throws loses the line, never the mark. */
  private log(level: "debug" | "warn", message: string): void {
    try {
      if (level === "warn") this.logger?.warn(message);
      else this.logger?.debug?.(message);
    } catch {
      // A logger never fails a launch.
    }
  }
}

/** The one line for a failed mark of scope, by kind; sleptMs is how long this mark waited. */
function failureLine(kind: FailureKind, scope: string, err: unknown, sleptMs: number): string {
  const msg = err instanceof Error ? err.message : String(err);
  const table = `DynamoDB table ${TABLE_NAME} in ${tableRegion(scope)}`;
  switch (kind) {
    case "rejected": {
      const r = credentialRejection(err)!;
      if (!r.partitionWide) {
        return (
          `lifecyclemark: could not mark spawn active in ${where(scope)}: the region does not know these credentials ` +
          `(${r.code}): ${msg}. No permission fixes that: it may be an opt-in region this account has not enabled, the ` +
          "credentials may carry a session token from the global STS endpoint, which opt-in regions do not accept, or " +
          "they may be another partition's. This provider does not ask that table again, so what it launches there is " +
          `not recorded in the lease, and not fenced from a teardown; other regions are still marked. (${table})`
        );
      }
      const p = partitionOf(tableRegion(scope));
      return (
        `lifecyclemark: could not mark spawn active in ${where(scope)}: AWS rejected these credentials (${r.code}): ` +
        `${msg}. No permission fixes that: they are expired, or their requests are not signed as their key signs. ` +
        `This provider does not ask ${p ? `any table in the ${p} partition` : "that table"} again, so what it launches ` +
        "is not recorded in the lease, and not fenced from a teardown. Renew them: a provider's credentials are fixed, " +
        `so a provider made with fresh ones marks again. (${table})`
      );
    }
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
      const w = waitErrorIn(err)!;
      const holder = w.owner ? ` (${w.owner}, heartbeat ${w.heartbeat ?? "unknown"})` : "";
      return (
        `lifecyclemark: a teardown is running in ${where(scope)} right now: it holds spawn's lifecycle lease${holder}` +
        `${waited(sleptMs)}. The launch is refused, as that teardown may delete ${atRisk(scope)}; a later mark of ` +
        `this scope by this provider does not wait for a teardown again. (${table})`
      );
    }
    case "closing":
      return (
        `lifecyclemark: a teardown is deleting the lifecycle table for ${where(scope)} right now${waited(sleptMs)}. ` +
        `The launch is refused, as that teardown may delete ${atRisk(scope)}; a later mark of this scope by this ` +
        `provider does not wait for a teardown again. (${table})`
      );
    case "unreachable":
      return (
        `lifecyclemark: could not reach the lease for ${where(scope)} within ${CALL_TIMEOUT_MS / 1000}s: ${msg}. The ` +
        "launch goes on unmarked and not fenced from a teardown, and this provider does not try that table again for " +
        `${UNREACHABLE_FOR_MS / 60_000} minutes: a host with no route to it would otherwise wait on it at every launch. ` +
        `(${table})`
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
 * f's answer, given a signal that aborts with signal or after ms (Go's
 * context.WithTimeout around each call). Rejects with an UnreachableError
 * after ms, or when f's connection could not be made (asUnreachable), and
 * with signal's reason as soon as it aborts, even when f does not honour its
 * signal.
 */
function withinCallTimeout<T>(f: (signal: AbortSignal) => Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const ac = new AbortController();
  return new Promise<T>((resolve, reject) => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (t !== undefined) clearTimeout(t);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      finish();
      ac.abort(signal!.reason);
      reject(signal!.reason);
    };
    t = setTimeout(() => {
      finish();
      const err = new UnreachableError(`lifecyclemark: DynamoDB did not answer within ${ms / 1000}s`);
      ac.abort(err);
      reject(err);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
    let p: Promise<T>;
    try {
      p = Promise.resolve(f(ac.signal));
    } catch (err) {
      p = Promise.reject(err);
    }
    p.then(
      (v) => {
        finish();
        resolve(v);
      },
      (err: unknown) => {
        finish();
        reject(signal?.aborted ? err : asUnreachable(err));
      },
    );
  });
}

/** p's value once it settles (undefined if it rejects), or not settled when signal aborts or timeoutMs passes. */
type Outcome<T> = { settled: true; value: T | undefined } | { settled: false };

/**
 * Resolves when p settles, as soon as signal aborts, or after timeoutMs (when
 * given), whichever is first.
 */
function settledOr<T>(p: Promise<T>, signal?: AbortSignal, timeoutMs?: number): Promise<Outcome<T>> {
  const settled = p.then(
    (value): Outcome<T> => ({ settled: true, value }),
    (): Outcome<T> => ({ settled: true, value: undefined }),
  );
  if (!signal && timeoutMs === undefined) return settled;
  if (signal?.aborted) return Promise.resolve({ settled: false });
  return new Promise((resolve) => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const done = (o: Outcome<T>) => {
      signal?.removeEventListener("abort", onAbort);
      if (t !== undefined) clearTimeout(t);
      resolve(o);
    };
    const onAbort = () => done({ settled: false });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (timeoutMs !== undefined) t = setTimeout(() => done({ settled: false }), timeoutMs);
    void settled.then(done);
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
 * a page that never launches on AWS never loads it. The marker bounds each
 * call, the SDK's retries included, at CALL_TIMEOUT_MS through its signal.
 */
export function sdkLeaseClients(credentials: LeaseCredentials): LeaseClientFactory {
  return async (region) => {
    const m = await import("@aws-sdk/client-dynamodb");
    const client = new m.DynamoDBClient({ region, credentials });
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
