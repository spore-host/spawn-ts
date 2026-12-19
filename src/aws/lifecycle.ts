// The creator half of spore.host's shared-account lifecycle lease: a port of
// MarkActive from github.com/spore-host/libs/lifecycle at v0.60.0, the libs Go
// spawn v0.179.0 builds with (creator.go, item.go, lifecycle.go, table.go,
// none changed since v0.57.0, which it was first ported from).
// spore-host/spawn-ts#143, part of leave-no-trace (spore-host/spore-host#752).
//
// Not to be confused with src/core/lifecycle.ts, the TTL/idle/cost engine. This
// one is the lease that lets the TTL reaper's account-idle sweep tear down what
// spawn created in an account once nothing has used it for 24 h, without racing
// a launch that is about to use it. The lease is the DynamoDB table
// spore-host-lifecycle, one per region plus the control region's (us-east-1)
// for the global scope, with one item per tool and scope.
//
// **This is a wire contract with Go.** A Go reader (lifecycle.InUse,
// IdleSince, the reaper's Observe and Claim) must judge a spawn-ts mark exactly
// as it judges a Go one, so every attribute name, type, expression and
// timestamp format below is libs's own. src/aws/lifecycle.contract.test.ts
// replays the requests libs v0.60.0 sends, rendered by
// scripts/gen-lifecycle-fixtures.sh, and holds this file to them. Change the
// requests here only by regenerating those fixtures from a libs release.
//
// The SDK is imported for types only: the requests are plain objects, sent
// through LifecycleApi (src/aws/lifecyclemark.ts adapts a DynamoDBClient,
// lazily imported), so the protocol can be tested without one.

import type {
  AttributeValue,
  CancellationReason,
  CreateTableCommandInput,
  DeleteItemCommandInput,
  DescribeTableCommandInput,
  TransactWriteItemsCommandInput,
} from "@aws-sdk/client-dynamodb";

/** The lifecycle table's name in every region (libs TableName). */
export const TABLE_NAME = "spore-host-lifecycle";
/** The scope of a tool's account-wide resources; its item lives in the control region (libs ScopeGlobal). */
export const SCOPE_GLOBAL = "global";
/** The pk of the item that exists only while the table is being deleted (libs SentinelKey). */
export const SENTINEL_KEY = "table#closing";

/** libs's Options defaults, in milliseconds. */
export const DEFAULT_POLL_INTERVAL_MS = 10_000;
export const DEFAULT_WAIT_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_STALE_AFTER_MS = 20 * 60_000;
export const DEFAULT_TABLE_POLL_INTERVAL_MS = 2_000;

const STATE_ACTIVE = "ACTIVE";

/**
 * A lease is live only while its heartbeat is a string at or after :stale; one
 * with no heartbeat, or one that is not a string, is stale (libs noLiveLease).
 */
const NO_LIVE_LEASE = "(attribute_not_exists(#lease) OR NOT (#lease.#heartbeat >= :stale))";

/** The closing sentinel is not a live closer's (libs sentinelStaleCond). */
const SENTINEL_STALE_COND = "NOT (#since >= :stale AND #since <= :future)";

/**
 * The DynamoDB calls MarkActive makes. Each rejects as the AWS SDK for
 * JavaScript v3 does: an error whose `name` is the error code, with the
 * modelled fields (`CancellationReasons`, `Item`) on it.
 */
export interface LifecycleApi {
  transactWriteItems(input: TransactWriteItemsCommandInput, signal?: AbortSignal): Promise<unknown>;
  describeTable(
    input: DescribeTableCommandInput,
    signal?: AbortSignal,
  ): Promise<{ Table?: { TableStatus?: string } } | undefined>;
  createTable(
    input: CreateTableCommandInput,
    signal?: AbortSignal,
  ): Promise<{ TableDescription?: { TableStatus?: string } } | undefined>;
  deleteItem(input: DeleteItemCommandInput, signal?: AbortSignal): Promise<unknown>;
}

export interface LifecycleOptions {
  /**
   * The client for a region, called once per region. `undefined` means there
   * is none to mark with: MarkActive then rejects with {@link NoLeaseClientError}.
   */
  api(region: string): LifecycleApi | undefined | Promise<LifecycleApi | undefined>;
  /** Holds the global scope's items. Required only for that scope. */
  controlRegion?: string;
  /** Names this caller in the table's tags. Default "unknown". */
  owner?: string;
  /** The clock, in Unix milliseconds. Default Date.now. */
  now?: () => number;
  /**
   * Waits ms, or until signal aborts (rejecting with its reason). `why` is what
   * the wait is for: a blocker ("lease", "sentinel", "conflict", "table"), or
   * "table CREATING" / "table DELETING" while the table changes.
   */
  sleep?: (ms: number, signal?: AbortSignal, why?: string) => Promise<void>;
  pollIntervalMs?: number;
  waitTimeoutMs?: number;
  staleAfterMs?: number;
  tablePollIntervalMs?: number;
}

/** A lifecycle failure, with the error that caused it on `cause`. */
export class LifecycleError extends Error {
  override readonly name: string = "LifecycleError";
  override readonly cause: unknown;
  constructor(message: string, cause?: unknown) {
    // Like Go's %w: the cause's message is part of this one.
    super(cause === undefined ? message : `${message}: ${messageOf(cause)}`);
    this.cause = cause;
  }
}

/** The client factory had no client for the region. */
export class NoLeaseClientError extends LifecycleError {
  override readonly name = "NoLeaseClientError";
}

/**
 * MarkActive gave up waiting (libs WaitError): a live teardown lease, the
 * table's closing sentinel, contending transactions, or a table transition did
 * not clear within the wait timeout.
 */
export class WaitError extends LifecycleError {
  override readonly name = "WaitError";
  constructor(
    readonly tool: string,
    readonly scope: string,
    readonly waitedMs: number,
    /** "lease", "sentinel", "conflict", "table", or "table <STATUS>". */
    readonly blocker: string,
    /** The blocking lease's owner, when blocker is "lease". */
    readonly owner?: string,
    /** The blocking lease's heartbeat, as stored, when blocker is "lease". */
    readonly heartbeat?: string,
  ) {
    super(
      `lifecycle: ${tool}/${scope}: gave up after ${Math.round(waitedMs / 1000)}s waiting on ${blocker}` +
        (owner ? ` held by ${owner} (heartbeat ${heartbeat ?? ""})` : ""),
    );
  }
}

/** Why one activation attempt could not commit (libs blocked). */
interface Blocked {
  what: "lease" | "sentinel" | "conflict" | "table";
  /** What cancelled it: the item, or the sentinel (ALL_OLD). */
  item?: Record<string, AttributeValue>;
}

/** The pk of a tool item (libs ItemKey). */
export function itemKey(tool: string, scope: string): string {
  return `tool#${tool}#${scope}`;
}

/**
 * A time as libs stores it: RFC 3339 at a fixed width, milliseconds, always
 * UTC "Z" (libs timeLayout), so DynamoDB's string comparison is chronological.
 */
export function formatTime(ms: number): string {
  return new Date(ms).toISOString();
}

/** The spore-host:created tag's value: RFC 3339 UTC, truncated to the second (libs tags.FormatCreated). */
export function formatCreated(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");
}

/**
 * Compares two stored strings as DynamoDB and Go do, by their UTF-8 bytes,
 * which order as code points. JavaScript's `<` compares UTF-16 code units,
 * which disagrees above U+FFFF.
 */
export function compareStored(a: string, b: string): number {
  const x = Array.from(a, (c) => c.codePointAt(0)!);
  const y = Array.from(b, (c) => c.codePointAt(0)!);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}

const S = (v: string): AttributeValue => ({ S: v });
const N = (v: number): AttributeValue => ({ N: String(v) });
const keyOf = (pk: string): Record<string, AttributeValue> => ({ pk: S(pk) });

/** The SDK error's code, which v3 sets as `name`. */
function codeOf(err: unknown): string | undefined {
  const name = (err as { name?: unknown } | null)?.name;
  return typeof name === "string" ? name : undefined;
}
const isNotFound = (err: unknown) => codeOf(err) === "ResourceNotFoundException";
const isInUse = (err: unknown) => codeOf(err) === "ResourceInUseException";

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Waits ms, or rejects with signal's reason as soon as it aborts. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal!.reason);
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** The lease protocol over the lifecycle tables (libs Client), creator side only. */
export class LifecycleClient {
  private readonly o: Required<Omit<LifecycleOptions, "controlRegion">> & { controlRegion?: string };
  private readonly apis = new Map<string, Promise<LifecycleApi | undefined>>();

  constructor(o: LifecycleOptions) {
    const pos = (v: number | undefined, d: number) => (v !== undefined && v > 0 ? v : d);
    this.o = {
      api: o.api,
      controlRegion: o.controlRegion,
      owner: o.owner || "unknown",
      now: o.now ?? Date.now,
      sleep: o.sleep ?? abortableSleep,
      pollIntervalMs: pos(o.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS),
      waitTimeoutMs: pos(o.waitTimeoutMs, DEFAULT_WAIT_TIMEOUT_MS),
      staleAfterMs: pos(o.staleAfterMs, DEFAULT_STALE_AFTER_MS),
      tablePollIntervalMs: pos(o.tablePollIntervalMs, DEFAULT_TABLE_POLL_INTERVAL_MS),
    };
  }

  /** The region whose table holds scope's items: the control region for global, scope itself otherwise. */
  regionFor(scope: string): string {
    if (scope !== SCOPE_GLOBAL) return scope;
    if (!this.o.controlRegion) throw new LifecycleError("lifecycle: scope global needs a control region");
    return this.o.controlRegion;
  }

  /**
   * Records that tool is about to create resources in scope (libs MarkActive).
   * Call it before creating, then create.
   *
   * It makes sure the table exists (waiting out a DELETING table, then creating
   * it, tagged), then in one transaction checks that the closing sentinel is
   * absent and sets state ACTIVE and epoch+1, removing idleSince and any stale
   * lease, on condition that no live lease exists. While a live teardown lease
   * or the sentinel is in the way it retries every poll interval (10 s), and
   * after the wait timeout (10 min) rejects with a {@link WaitError}. A
   * sentinel older than the stale bound (20 min) was abandoned by a crashed
   * closer: it is removed, and the mark carries on.
   *
   * Resolving means no teardown of this tool and scope can be deleting: one
   * that claims later must first see the tool idle for its grace period, and
   * one that held a lease before has lost it. An aborted signal rejects with
   * its reason.
   */
  async markActive(tool: string, scope: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.activate(tool, scope, signal);
    } catch (err) {
      // An abort mid-request surfaces as the SDK's AbortError: the reason is
      // the caller's.
      if (signal?.aborted) throw signal.reason;
      throw err;
    }
  }

  /** libs activate, for MarkActive (no hold, no creator mark). */
  private async activate(tool: string, scope: string, signal?: AbortSignal): Promise<void> {
    const { api, region, key } = await this.target(tool, scope);
    const start = this.now();
    let missing = 0;
    let polls = 0;
    let quick = false; // the last retry went at once
    for (;;) {
      signal?.throwIfAborted();
      let now = this.now();
      let b: Blocked | null;
      try {
        b = await this.activateOnce(api, key, tool, scope, now, signal);
      } catch (err) {
        if (!isNotFound(err)) throw new LifecycleError(`lifecycle: mark ${key} active`, err);
        // No table (or one mid-transition): make sure it exists, then try
        // again. A table that keeps vanishing is waited for like any other
        // blocker.
        await this.ensureTable(api, region, tool, scope, start, signal);
        if (++missing < 3) continue;
        b = { what: "table" };
      }
      if (b === null) return;
      missing = 0;
      // Every retry below counts toward the wait. One whose cause it can
      // remove (a dead closer's sentinel) goes at once, but never twice in a
      // row.
      let retryNow = false;
      if (b.what === "sentinel" && this.sentinelStale(b.item, now)) {
        // At once only if it is gone: a live closer's that replaced it is
        // waited for like any other.
        retryNow = await this.clearStaleSentinel(api, now, signal);
      }
      now = this.now();
      polls++;
      if (retryNow && !quick) {
        quick = true;
        continue;
      }
      quick = false;
      // Polls are counted as well as timed, so a clock that stalls cannot make
      // the wait endless.
      const waited = Math.max(now - start, (polls - 1) * this.o.pollIntervalMs);
      if (waited >= this.o.waitTimeoutMs) {
        const lease = b.what === "lease" ? leaseOf(b.item) : undefined;
        throw new WaitError(tool, scope, waited, b.what, lease?.owner || undefined, lease?.heartbeat);
      }
      await this.o.sleep(this.o.pollIntervalMs, signal, b.what);
    }
  }

  /** The Client's clock at the stored precision, milliseconds (libs Client.now). */
  private now(): number {
    return Math.floor(this.o.now());
  }

  /** The heartbeat (or sentinel) time before which a lease is stale, as of now. */
  private staleBefore(now: number): string {
    return formatTime(now - this.o.staleAfterMs);
  }

  private async target(tool: string, scope: string): Promise<{ api: LifecycleApi; region: string; key: string }> {
    if (!tool || tool.includes("#")) throw new LifecycleError(`lifecycle: invalid tool ${JSON.stringify(tool)}`);
    if (!scope || scope.includes("#")) throw new LifecycleError(`lifecycle: invalid scope ${JSON.stringify(scope)}`);
    const region = this.regionFor(scope);
    if (!region) throw new LifecycleError("lifecycle: empty region");
    let p = this.apis.get(region);
    if (!p) {
      p = Promise.resolve(this.o.api(region));
      this.apis.set(region, p);
    }
    const api = await p;
    if (!api) throw new NoLeaseClientError(`lifecycle: no dynamodb client for ${region}`);
    return { api, region, key: itemKey(tool, scope) };
  }

  /**
   * One activation transaction (libs activateOnce, for MarkActive: no hold, no
   * creator mark). Resolves null when it committed, or the blocker when the
   * transaction was cancelled; rejects with any other error.
   */
  private async activateOnce(
    api: LifecycleApi,
    key: string,
    tool: string,
    scope: string,
    now: number,
    signal?: AbortSignal,
  ): Promise<Blocked | null> {
    const names: Record<string, string> = {};
    for (const a of ["state", "epoch", "tool", "scope", "idleSince", "lease", "heartbeat", "incomplete", "activeAt", "lastActivityAt"]) {
      names[`#${a}`] = a;
    }
    const values: Record<string, AttributeValue> = {
      ":active": S(STATE_ACTIVE),
      ":zero": N(0),
      ":one": N(1),
      ":tool": S(tool),
      ":scope": S(scope),
      ":stale": S(this.staleBefore(now)),
      ":now": S(formatTime(now)),
    };
    let set =
      "SET #state = :active, #epoch = if_not_exists(#epoch, :zero) + :one, #tool = :tool, #scope = :scope, #activeAt = :now, " +
      "#lastActivityAt = :now" +
      stamp(STATE_ACTIVE, names, values);
    // MarkActive: activity with no end of its own, in use for the reader's
    // mark bound (libs InUse's PulseAt).
    set += ", #pulseAt = :now";
    names["#pulseAt"] = "pulseAt";
    try {
      await api.transactWriteItems(
        {
          TransactItems: [
            sentinelAbsent(),
            {
              Update: {
                TableName: TABLE_NAME,
                Key: keyOf(key),
                UpdateExpression: `${set} REMOVE #idleSince, #lease, #incomplete`,
                ConditionExpression: NO_LIVE_LEASE,
                ExpressionAttributeNames: names,
                ExpressionAttributeValues: values,
                ReturnValuesOnConditionCheckFailure: "ALL_OLD",
              },
            },
          ],
        },
        signal,
      );
      return null;
    } catch (err) {
      return classifyCancel(err);
    }
  }

  /**
   * Resolves once the table in region accepts writes (libs ensureTable). A
   * DELETING table is waited out and then created; a CREATING one is waited
   * for. Of several callers creating it at once one wins, and the others'
   * ResourceInUseException is fine. Gives up with a WaitError once start is
   * the wait timeout ago.
   */
  private async ensureTable(
    api: LifecycleApi,
    region: string,
    tool: string,
    scope: string,
    start: number,
    signal?: AbortSignal,
  ): Promise<void> {
    for (let polls = 0; ; polls++) {
      let status = "";
      try {
        const out = await api.describeTable({ TableName: TABLE_NAME }, signal);
        if (out?.Table) status = out.Table.TableStatus ?? "";
      } catch (err) {
        if (!isNotFound(err)) throw new LifecycleError(`lifecycle: describe ${TABLE_NAME} in ${region}`, err);
        let created: Awaited<ReturnType<LifecycleApi["createTable"]>> = undefined;
        try {
          created = await api.createTable(this.createTableInput(region), signal);
        } catch (cerr) {
          if (!isInUse(cerr)) throw new LifecycleError(`lifecycle: create ${TABLE_NAME} in ${region}`, cerr);
        }
        status = created?.TableDescription?.TableStatus || "CREATING";
      }
      switch (status) {
        case "ACTIVE":
        case "UPDATING":
          return;
        case "CREATING":
        case "DELETING":
          break;
        default:
          throw new LifecycleError(`lifecycle: ${TABLE_NAME} in ${region} is ${JSON.stringify(status)}`);
      }
      const waited = Math.max(this.now() - start, polls * this.o.tablePollIntervalMs);
      if (waited >= this.o.waitTimeoutMs) throw new WaitError(tool, scope, waited, `table ${status}`);
      await this.o.sleep(this.o.tablePollIntervalMs, signal, `table ${status}`);
    }
  }

  /**
   * The table, as libs creates it: hash key pk (S), on demand, tagged with the
   * standard spore-host set (ManagedBy spore-host, never Role=service: libs
   * TableTags explains why) plus Component=lifecycle, sorted by key.
   */
  private createTableInput(region: string): CreateTableCommandInput {
    return {
      TableName: TABLE_NAME,
      AttributeDefinitions: [{ AttributeName: "pk", AttributeType: "S" }],
      KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }],
      BillingMode: "PAY_PER_REQUEST",
      Tags: Object.entries(tableTags(region, this.now(), this.o.owner))
        .sort(([a], [b]) => compareStored(a, b))
        .map(([Key, Value]) => ({ Key, Value })),
    };
  }

  /**
   * Whether a closing sentinel is one no live closer holds (libs
   * sentinelStale): a live one's since, as stored, is a string from
   * now-staleAfter to now+staleAfter. One with no since, or one that is not a
   * string, is stale.
   */
  private sentinelStale(item: Record<string, AttributeValue> | undefined, now: number): boolean {
    const v = item?.since;
    if (!v || typeof v.S !== "string") return true;
    return compareStored(v.S, this.staleBefore(now)) < 0 || compareStored(v.S, formatTime(now + this.o.staleAfterMs)) > 0;
  }

  /**
   * Removes a stale closing sentinel, on condition that it is still stale, so a
   * live closer's written since is left alone (libs clearStaleSentinel).
   * Resolves whether the way is clear: true when it removed the sentinel or
   * none is left (or no table), false when a live closer's is there.
   */
  private async clearStaleSentinel(api: LifecycleApi, now: number, signal?: AbortSignal): Promise<boolean> {
    try {
      await api.deleteItem(
        {
          TableName: TABLE_NAME,
          Key: keyOf(SENTINEL_KEY),
          ConditionExpression: `attribute_exists(#pk) AND ${SENTINEL_STALE_COND}`,
          ExpressionAttributeNames: { "#pk": "pk", "#since": "since" },
          ExpressionAttributeValues: {
            ":stale": S(this.staleBefore(now)),
            ":future": S(formatTime(now + this.o.staleAfterMs)),
          },
          ReturnValuesOnConditionCheckFailure: "ALL_OLD",
        },
        signal,
      );
      return true;
    } catch (err) {
      if (isNotFound(err)) return true;
      if (codeOf(err) === "ConditionalCheckFailedException") {
        // Gone already, or a live closer's.
        return Object.keys((err as { Item?: Record<string, unknown> }).Item ?? {}).length === 0;
      }
      throw new LifecycleError("lifecycle: remove stale closing sentinel", err);
    }
  }
}

/**
 * The SET clause every libs write that sets the state adds (libs stamp, with
 * bump: an activation): the state it leaves and the epoch it bumps to, so a
 * reader can tell a later write by an older client (Item.StampState).
 */
function stamp(state: string, names: Record<string, string>, values: Record<string, AttributeValue>): string {
  names["#stampState"] = "stampState";
  names["#stampEpoch"] = "stampEpoch";
  names["#epoch"] = "epoch";
  values[":stampState"] = S(state);
  values[":szero"] = N(0);
  values[":sone"] = N(1);
  return ", #stampState = :stampState, #stampEpoch = if_not_exists(#epoch, :szero) + :sone";
}

/** The transaction item that fails if the table is closing (libs sentinelAbsent). */
function sentinelAbsent(): NonNullable<TransactWriteItemsCommandInput["TransactItems"]>[number] {
  return {
    ConditionCheck: {
      TableName: TABLE_NAME,
      Key: keyOf(SENTINEL_KEY),
      ConditionExpression: "attribute_not_exists(#pk)",
      ExpressionAttributeNames: { "#pk": "pk" },
      ReturnValuesOnConditionCheckFailure: "ALL_OLD",
    },
  };
}

/**
 * The cancellation of a [sentinelAbsent, update] transaction as a Blocked (libs
 * classifyCancel). Any other error is rethrown.
 */
function classifyCancel(err: unknown): Blocked {
  if (codeOf(err) !== "TransactionCanceledException") throw err;
  const reasons: CancellationReason[] = (err as { CancellationReasons?: CancellationReason[] }).CancellationReasons ?? [];
  const ccf = (i: number) => (i < reasons.length && reasons[i].Code === "ConditionalCheckFailed" ? reasons[i] : undefined);
  const sentinel = ccf(0);
  if (sentinel) return { what: "sentinel", item: sentinel.Item };
  const lease = ccf(1);
  if (lease) return { what: "lease", item: lease.Item };
  // TransactionConflict, ThrottlingError and the like: retry after a poll.
  return { what: "conflict" };
}

/** The lease on an item, as stored (libs decodeItem's Lease). */
function leaseOf(item: Record<string, AttributeValue> | undefined): { owner: string; heartbeat?: string } | undefined {
  const l = item?.lease?.M;
  if (!l) return undefined;
  return { owner: l.owner?.S ?? "", heartbeat: l.heartbeat?.S };
}

/**
 * The tags the lifecycle table is created with in region (libs TableTags): the
 * standard spore-host set with ManagedBy spore-host (ToolShared), so no one
 * tool's teardown removes it, plus Component=lifecycle. Deliberately not
 * Role=service: backstops' roles deny resources carrying it, and they must
 * read and write this table.
 */
export function tableTags(region: string, nowMs: number, owner: string): Record<string, string> {
  const t: Record<string, string> = {
    "spore-host:managed-by": "spore-host",
    "spore-host:created": formatCreated(nowMs),
    "spore-host:schema": "1",
  };
  if (region) t["spore-host:scope"] = region;
  if (owner) t["spore-host:owner"] = owner;
  t["spore-host:component"] = "lifecycle";
  return t;
}
