// spawn-ts's caller of the lifecycle lease, held to Go spawn's pkg/lifecyclemark
// (src/aws/testdata/lifecyclemark.spawn-v*.json, rendered by
// scripts/gen-lifecycle-fixtures.sh), and its behaviour: fail-silent, one log
// line, refusals tracked per table, the infra account and other partitions
// skipped, concurrent marks shared, an abort honoured.

import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { TransactionCanceledException, DynamoDBServiceException } from "@aws-sdk/client-dynamodb";
import type { TransactWriteItemsCommandInput } from "@aws-sdk/client-dynamodb";
import { SCOPE_GLOBAL, type LifecycleApi } from "./lifecycle.js";
import {
  CACHE_FOR_MS,
  CONTROL_REGION,
  INFRA_ACCOUNT_ID,
  LifecycleMarker,
  REQUIRED_ACTIONS,
  TABLE_ARN_PATTERN,
  TOOL,
  USER_POLICY,
  WAIT_NOTICE_MS,
  arnPartition,
  globalReachable,
  globalReachableFor,
  isRefusal,
  tableRegion,
  type LeaseClientFactory,
} from "./lifecyclemark.js";

/** The fixtures this file holds spawn-ts to. Move them with scripts/gen-lifecycle-fixtures.sh. */
const SPAWN_FIXTURE = "lifecyclemark.spawn-v0.171.0.json";
const LIBS_FIXTURE = "lifecycle-markactive.libs-v0.57.0.json";

const spawn = JSON.parse(readFileSync(new URL(`./testdata/${SPAWN_FIXTURE}`, import.meta.url), "utf8"));
const libs = JSON.parse(readFileSync(new URL(`./testdata/${LIBS_FIXTURE}`, import.meta.url), "utf8"));

/** An AWS SDK v3 error with this code, as the client raises it. */
function awsError(name: string, message = name): Error {
  return new DynamoDBServiceException({ name, message, $fault: "client", $metadata: { httpStatusCode: 400 } });
}

describe(`spawn-ts's lease caller against Go spawn (${SPAWN_FIXTURE})`, () => {
  it("has Go's constants", () => {
    expect(TOOL).toBe(spawn.tool);
    expect(CONTROL_REGION).toBe(spawn.controlRegion);
    expect(SCOPE_GLOBAL).toBe(spawn.scopeGlobal);
    expect([...REQUIRED_ACTIONS]).toStrictEqual(spawn.requiredActions);
    expect(TABLE_ARN_PATTERN).toBe(spawn.tableArnPattern);
    expect(USER_POLICY).toBe(spawn.userPolicy);
    expect(INFRA_ACCOUNT_ID).toBe(spawn.infraAccountId);
    expect(CACHE_FOR_MS).toBe(spawn.cacheForMs);
    expect(WAIT_NOTICE_MS).toBe(spawn.waitNoticeMs);
  });

  it("agrees on which regions reach the global table (GlobalReachable)", () => {
    for (const r of spawn.globalReachable) expect([r.region, globalReachable(r.region)]).toStrictEqual([r.region, r.reachable]);
  });

  it("agrees on which marks reach it (globalReachable)", () => {
    for (const r of spawn.globalReachFor) {
      expect([r, globalReachableFor(r.cfgRegion, r.scopes, r.arnPartition)]).toStrictEqual([r, r.reachable]);
    }
  });

  it("reads an ARN's partition as Go's arn.Parse does", () => {
    for (const r of spawn.arnPartition) expect([r.arn, arnPartition(r.arn)]).toStrictEqual([r.arn, r.partition]);
  });

  it("agrees on what is a refusal (isRefusal): an API error by its code, anything else by its message", () => {
    for (const r of spawn.isRefusal) {
      const err = r.code ? awsError(r.code, r.message) : new Error(r.message);
      expect([r, isRefusal(err)]).toStrictEqual([r, r.refusal]);
    }
  });

  it("finds a refusal wrapped as a cause", () => {
    const wrapped = new Error("lifecycle: mark tool#spawn#us-west-2 active", { cause: awsError("AccessDeniedException") });
    expect(isRefusal(wrapped)).toBe(true);
  });

  it("exports the actions and the table ARN from the package", async () => {
    const pkg = await import("../index.js");
    expect([...pkg.LIFECYCLE_LEASE_ACTIONS]).toStrictEqual(spawn.requiredActions);
    expect(pkg.LIFECYCLE_LEASE_TABLE_ARN).toBe(spawn.tableArnPattern);
  });

  it("puts each scope's item in Go's table region", () => {
    for (const r of spawn.tableRegion) expect(tableRegion(r.scope)).toBe(r.region);
  });
});

/** One canned answer per TransactWriteItems, by table region; records every call. */
function world(answer: (region: string, key: string, n: number) => unknown | Promise<unknown>) {
  const calls: { region: string; key: string }[] = [];
  const apis = new Map<string, LifecycleApi>();
  const factory: LeaseClientFactory = (region) => {
    let a = apis.get(region);
    if (!a) {
      a = {
        transactWriteItems: async (input: TransactWriteItemsCommandInput) => {
          const key = input.TransactItems![1].Update!.Key!.pk.S!;
          calls.push({ region, key });
          const r = await answer(region, key, calls.length);
          if (r instanceof Error) throw r;
          return {};
        },
        describeTable: async () => ({ Table: { TableStatus: "ACTIVE" } }),
        createTable: async () => ({ TableDescription: { TableStatus: "ACTIVE" } }),
        deleteItem: async () => ({}),
      };
      apis.set(region, a);
    }
    return a;
  };
  let clock = Date.UTC(2026, 11, 5, 17, 0, 0);
  const slept: number[] = [];
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  const marker = new LifecycleMarker({
    factory,
    logger,
    now: () => clock,
    sleep: async (ms) => {
      slept.push(ms);
      clock += ms;
    },
  });
  return { calls, marker, logger, slept, advance: (ms: number) => (clock += ms) };
}

const dev = { accountId: "435415984226", partition: "aws" };
const both = ["us-west-2", SCOPE_GLOBAL];

describe("LifecycleMarker.mark", () => {
  it("marks the launch region, then global in the control region's table", async () => {
    const w = world(() => undefined);
    await w.marker.mark(dev, "us-west-2", both);
    expect(w.calls).toStrictEqual([
      { region: "us-west-2", key: "tool#spawn#us-west-2" },
      { region: "us-east-1", key: "tool#spawn#global" },
    ]);
    expect(w.logger.warn).not.toHaveBeenCalled();
  });

  it("stands a successful mark in for the next for an hour, then marks again", async () => {
    const w = world(() => undefined);
    await w.marker.mark(dev, "us-west-2", both);
    w.advance(CACHE_FOR_MS - 1);
    await w.marker.mark(dev, "us-west-2", both);
    expect(w.calls).toHaveLength(2);
    w.advance(1);
    await w.marker.mark(dev, "us-west-2", both);
    expect(w.calls).toHaveLength(4);
  });

  it("never marks in spore.host's infra account", async () => {
    const w = world(() => undefined);
    await w.marker.mark({ accountId: INFRA_ACCOUNT_ID, partition: "aws" }, "us-west-2", both);
    expect(w.calls).toStrictEqual([]);
  });

  it("outside the aws partition marks only the region, and says why once", async () => {
    const w = world(() => undefined);
    const gov = { accountId: "123456789012", partition: "aws-us-gov" };
    await w.marker.mark(gov, "us-gov-west-1", ["us-gov-west-1", SCOPE_GLOBAL]);
    w.advance(CACHE_FOR_MS);
    await w.marker.mark(gov, "us-gov-west-1", ["us-gov-west-1", SCOPE_GLOBAL]);
    expect(w.calls.map((c) => c.key)).toStrictEqual(["tool#spawn#us-gov-west-1", "tool#spawn#us-gov-west-1"]);
    expect(w.logger.debug.mock.calls.filter(([m]) => /not marking the global scope/.test(m))).toHaveLength(1);
  });

  it("never rejects, logs one line per table, and a refusal of one table doesn't stop the other", async () => {
    const w = world((region) => (region === "us-east-1" ? awsError("AccessDeniedException", "denied by an SCP") : undefined));
    await expect(w.marker.mark(dev, "us-west-2", both)).resolves.toBeUndefined();
    w.advance(CACHE_FOR_MS);
    await w.marker.mark(dev, "us-west-2", both);
    // us-west-2 twice (the cache expired); us-east-1 once, then never again.
    expect(w.calls.map((c) => c.region)).toStrictEqual(["us-west-2", "us-east-1", "us-west-2"]);
    expect(w.logger.warn).toHaveBeenCalledTimes(1);
    const line = w.logger.warn.mock.calls[0][0] as string;
    expect(line).toMatch(/could not mark spawn active in the global scope \(us-east-1\).*denied by an SCP.*the launch goes on/);
    for (const a of REQUIRED_ACTIONS) expect(line).toContain(a);
    expect(line).toContain(TABLE_ARN_PATTERN);
  });

  it("skips global after a refusal of its table in the same mark (us-east-1 holds both)", async () => {
    const w = world(() => awsError("AccessDeniedException"));
    await w.marker.mark(dev, "us-east-1", ["us-east-1", SCOPE_GLOBAL]);
    expect(w.calls.map((c) => c.key)).toStrictEqual(["tool#spawn#us-east-1"]);
  });

  it("asks again after a failure that is not a refusal", async () => {
    const w = world((_r, _k, n) => (n === 1 ? awsError("InternalServerError", "try again") : undefined));
    await w.marker.mark(dev, "us-west-2", ["us-west-2"]);
    await w.marker.mark(dev, "us-west-2", ["us-west-2"]);
    expect(w.calls).toHaveLength(2);
    expect(w.logger.warn).toHaveBeenCalledTimes(1);
  });

  it("with no lease client, marks nothing and says nothing, ever", async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const factory = vi.fn(() => undefined);
    const m = new LifecycleMarker({ factory, logger });
    await m.mark(dev, "us-west-2", both);
    await m.mark(dev, "us-west-2", both);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.debug).not.toHaveBeenCalled();
  });

  it("asks a factory that failed (a lazy chunk that didn't load) again on the next mark", async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
    let n = 0;
    const factory = vi.fn(async (): Promise<LifecycleApi> => {
      if (n++ === 0) throw new TypeError("Failed to fetch dynamically imported module");
      return { transactWriteItems: async () => ({}), describeTable: async () => ({}), createTable: async () => ({}), deleteItem: async () => ({}) };
    });
    const m = new LifecycleMarker({ factory, logger });
    await m.mark(dev, "us-west-2", ["us-west-2"]);
    await m.mark(dev, "us-west-2", ["us-west-2"]);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("never rejects, and a logger that throws can't skip the global scope", async () => {
    const w = world((region) => (region === "us-west-2" ? awsError("AccessDeniedException") : undefined));
    w.logger.warn.mockImplementation(() => {
      throw new Error("logger broke");
    });
    w.logger.debug.mockImplementation(() => {
      throw new Error("logger broke");
    });
    await expect(w.marker.mark(dev, "us-west-2", both)).resolves.toBeUndefined();
    expect(w.calls.map((c) => c.key)).toStrictEqual(["tool#spawn#us-west-2", "tool#spawn#global"]);
  });

  it("logs each kind of failure once per table, so a later refusal is never silent", async () => {
    const w = world((_r, _k, n) => (n === 1 ? awsError("InternalServerError", "try again") : awsError("AccessDeniedException", "denied")));
    await w.marker.mark(dev, "us-west-2", ["us-west-2"]);
    await w.marker.mark(dev, "us-west-2", ["us-west-2"]);
    await w.marker.mark(dev, "us-west-2", ["us-west-2"]); // refused: not asked
    expect(w.calls).toHaveLength(2);
    const warns = w.logger.warn.mock.calls.map(([m]) => m as string);
    expect(warns).toHaveLength(2);
    expect(warns[0]).toMatch(/could not mark spawn active in us-west-2: .*try again.*the next launch tries again/);
    expect(warns[1]).toMatch(/could not mark spawn active in us-west-2 in the shared-account lifecycle lease.*denied.*may not use the lease/);
  });

  it("shares one attempt among concurrent marks of a scope", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const w = world(async () => {
      await gate;
    });
    const all = Promise.all([1, 2, 3].map(() => w.marker.mark(dev, "us-west-2", ["us-west-2"])));
    await Promise.resolve();
    release();
    await all;
    expect(w.calls).toHaveLength(1);
  });

  it(
    "waits on a Go-written item with a live lease for Go's 10 minutes, then gives up silently " +
      "(the global table is still marked)",
    async () => {
      // The answer DynamoDB gives a mark of a Go backstop's claimed item: the
      // transaction cancelled by the update's condition, with the item (ALL_OLD).
      const s = libs.scenarios.find((x: { name: string }) => x.name === "live-lease-waits-then-gives-up");
      const cancel = s.calls[0].error;
      expect(cancel.CancellationReasons[1].Item.lease.M.owner.S).toBe("spawn-ttl-reaper/us-east-1");
      const w = world((region) =>
        region === "us-west-2"
          ? new TransactionCanceledException({ message: cancel.message, $metadata: {}, CancellationReasons: cancel.CancellationReasons })
          : undefined,
      );
      await expect(w.marker.mark(dev, "us-west-2", both)).resolves.toBeUndefined();
      // An attempt at 0 s and every 10 s to 600 s; then the global scope.
      expect(w.calls.filter((c) => c.region === "us-west-2")).toHaveLength(61);
      expect(w.slept.reduce((a, b) => a + b, 0)).toBe(600_000);
      expect(w.slept.every((ms) => ms === 10_000)).toBe(true);
      expect(w.calls[w.calls.length - 1]).toStrictEqual({ region: "us-east-1", key: "tool#spawn#global" });
      // The wait is said once, past 30 s; the give-up once, as what it is: a
      // teardown running now, and what it may delete.
      const warns = w.logger.warn.mock.calls.map(([m]) => m as string);
      expect(warns).toHaveLength(2);
      expect(warns[0]).toMatch(/^waiting for a teardown that holds spawn's lifecycle lease in us-west-2 before launching/);
      expect(warns[1]).toMatch(
        /a teardown is running in us-west-2 right now: it holds spawn's lifecycle lease \(spawn-ttl-reaper\/us-east-1, heartbeat 2026-12-05T16:59:00\.123Z\), through all of the 600s this launch waited\. The launch goes on without the lease.*may delete spawn's resources in us-west-2/,
      );
      expect(warns[1]).not.toMatch(/unavailable/);
      // A wait is not a refusal: the next launch tries again.
      await w.marker.mark(dev, "us-west-2", ["us-west-2"]);
      expect(w.calls.filter((c) => c.region === "us-west-2")).toHaveLength(122);
    },
  );

  it("bounds the whole mark at 10 minutes: a second blocked scope gets one attempt, not 10 more minutes", async () => {
    const s = libs.scenarios.find((x: { name: string }) => x.name === "live-lease-waits-then-gives-up");
    const cancel = s.calls[0].error;
    const w = world(
      () => new TransactionCanceledException({ message: cancel.message, $metadata: {}, CancellationReasons: cancel.CancellationReasons }),
    );
    await w.marker.mark(dev, "us-west-2", both);
    expect(w.slept.reduce((a, b) => a + b, 0)).toBe(600_000);
    expect(w.calls.filter((c) => c.region === "us-west-2")).toHaveLength(61);
    // Global: its one attempt, then a second at once that gives up.
    expect(w.calls.filter((c) => c.region === "us-east-1")).toHaveLength(2);
    const warns = w.logger.warn.mock.calls.map(([m]) => m as string);
    expect(warns.filter((m) => /a teardown is running/.test(m))).toHaveLength(2);
    expect(warns[warns.length - 1]).toMatch(
      /in the global scope \(us-east-1\) right now.*this launch's wait was already spent on another scope.*the IAM instance profile this launch runs on/,
    );
  });

  it("gives the second scope what the first left of the budget", async () => {
    const s = libs.scenarios.find((x: { name: string }) => x.name === "live-lease-waits-then-gives-up");
    const cancel = s.calls[0].error;
    // The region's teardown lets go after 4 minutes; the global one never does.
    const w = world((region, _k, n) =>
      region === "us-west-2" && n > 25
        ? undefined
        : new TransactionCanceledException({ message: cancel.message, $metadata: {}, CancellationReasons: cancel.CancellationReasons }),
    );
    await w.marker.mark(dev, "us-west-2", both);
    expect(w.calls.filter((c) => c.region === "us-west-2")).toHaveLength(26);
    expect(w.slept.reduce((a, b) => a + b, 0)).toBe(600_000);
  });

  it("words the wait by what blocks it, and counts each mark's wait afresh", async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
    let clock = Date.UTC(2026, 11, 5, 17, 0, 0);
    let tx = 0;
    let describes = 0;
    const live = new TransactionCanceledException({
      message: "cancelled",
      $metadata: {},
      CancellationReasons: [{ Code: "None" }, { Code: "ConditionalCheckFailed" }],
    });
    const m = new LifecycleMarker({
      logger,
      now: () => clock,
      sleep: async (ms) => void (clock += ms),
      factory: () => ({
        // First mark: no table, created over 40 s. Then two marks that each
        // wait 20 s on a lease.
        transactWriteItems: async () => {
          tx++;
          if (tx === 1) throw awsError("ResourceNotFoundException");
          if ([3, 4, 6, 7].includes(tx)) throw live;
          return {};
        },
        describeTable: async () =>
          describes++ === 0 ? Promise.reject(awsError("ResourceNotFoundException")) : { Table: { TableStatus: describes > 21 ? "ACTIVE" : "CREATING" } },
        createTable: async () => ({ TableDescription: { TableStatus: "CREATING" } }),
        deleteItem: async () => ({}),
      }),
    });
    await m.mark(dev, "us-west-2", ["us-west-2"]);
    expect(logger.warn.mock.calls.map(([x]) => x)).toStrictEqual([
      expect.stringMatching(/^waiting for the new lifecycle table for us-west-2 to be created before launching/),
    ]);
    clock += CACHE_FOR_MS;
    await m.mark(dev, "us-west-2", ["us-west-2"]);
    clock += CACHE_FOR_MS;
    await m.mark(dev, "us-west-2", ["us-west-2"]);
    // 20 s each: under the notice, though 40 s in all.
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.debug.mock.calls.map(([x]) => x)).toContain(
      "lifecyclemark: waiting for a teardown that holds spawn's lifecycle lease in us-west-2",
    );
  });

  it("stops at once when the caller aborts, without counting it as a failure", async () => {
    const live = new TransactionCanceledException({
      message: "cancelled",
      $metadata: {},
      CancellationReasons: [{ Code: "None" }, { Code: "ConditionalCheckFailed" }],
    });
    const calls: string[] = [];
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const api: LifecycleApi = {
      transactWriteItems: async () => {
        calls.push("twi");
        throw live;
      },
      describeTable: async () => ({}),
      createTable: async () => ({}),
      deleteItem: async () => ({}),
    };
    let sleeping!: () => void;
    let asleep = new Promise<void>((r) => (sleeping = r));
    const m = new LifecycleMarker({
      factory: () => api,
      logger,
      // A sleep that only an abort ends.
      sleep: (_ms, signal) =>
        new Promise((_res, rej) => {
          sleeping();
          signal?.addEventListener("abort", () => rej(signal.reason), { once: true });
        }),
    });
    const ac = new AbortController();
    const done = m.mark(dev, "us-west-2", ["us-west-2"], ac.signal);
    await asleep;
    ac.abort();
    await expect(done).resolves.toBeUndefined();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toStrictEqual(["twi"]);
    expect(logger.warn).not.toHaveBeenCalled();
    // An aborted signal marks nothing.
    await m.mark(dev, "us-west-2", ["us-west-2"], AbortSignal.abort());
    expect(calls).toStrictEqual(["twi"]);
    // Not cached, not refused: the next mark tries again.
    asleep = new Promise<void>((r) => (sleeping = r));
    const ac2 = new AbortController();
    const again = m.mark(dev, "us-west-2", ["us-west-2"], ac2.signal);
    await asleep;
    ac2.abort();
    await again;
    expect(calls).toStrictEqual(["twi", "twi"]);
  });

  it("keeps a shared mark going while another caller still waits on it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const w = world(async () => {
      await gate;
    });
    const ac = new AbortController();
    const first = w.marker.mark(dev, "us-west-2", ["us-west-2"], ac.signal);
    const second = w.marker.mark(dev, "us-west-2", ["us-west-2"]);
    await Promise.resolve();
    ac.abort();
    await first;
    release();
    await second;
    expect(w.calls).toHaveLength(1);
    // It committed, so the next mark is the cached one.
    await w.marker.mark(dev, "us-west-2", ["us-west-2"]);
    expect(w.calls).toHaveLength(1);
  });
});
