// spawn-ts's caller of the lifecycle lease, held to Go spawn's pkg/lifecyclemark
// (src/aws/testdata/lifecyclemark.spawn-v*.json, rendered by
// scripts/gen-lifecycle-fixtures.sh), and its behaviour: a running teardown
// refuses the launch (#150), anything else is one log line and the launch goes
// on, refusals tracked per table, credentials rejected outright tracked per
// partition (#153), an unreachable table skipped for a window, the infra
// account and other partitions skipped, concurrent marks shared, an abort
// honoured.

import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { TransactionCanceledException, DynamoDBServiceException } from "@aws-sdk/client-dynamodb";
import type { TransactWriteItemsCommandInput } from "@aws-sdk/client-dynamodb";
import { LifecycleError, SCOPE_GLOBAL, WaitError, type LifecycleApi } from "./lifecycle.js";
import {
  CACHE_FOR_MS,
  CALL_TIMEOUT_MS,
  CONTROL_REGION,
  FAILURE_EFFECTS,
  INFRA_ACCOUNT_ID,
  LifecycleMarker,
  REQUIRED_ACTIONS,
  SPAWN_INSTANCE_PROFILE,
  TABLE_ARN_PATTERN,
  TOOL,
  TeardownRunningError,
  UNREACHABLE_FOR_MS,
  USER_POLICY,
  UnreachableError,
  WAIT_NOTICE_MS,
  arnPartition,
  asUnreachable,
  credentialRejection,
  failureKind,
  globalReachable,
  globalReachableFor,
  isRefusal,
  launchScopes,
  partitionOf,
  tableRegion,
  usesSpawnIAM,
  type LeaseClientFactory,
} from "./lifecyclemark.js";

/** The fixtures this file holds spawn-ts to. Move them with scripts/gen-lifecycle-fixtures.sh. */
const SPAWN_FIXTURE = "lifecyclemark.spawn-v0.181.0.json";
const LIBS_FIXTURE = "lifecycle-markactive.libs-v0.60.0.json";

const spawn = JSON.parse(readFileSync(new URL(`./testdata/${SPAWN_FIXTURE}`, import.meta.url), "utf8"));
const libs = JSON.parse(readFileSync(new URL(`./testdata/${LIBS_FIXTURE}`, import.meta.url), "utf8"));

/** An AWS SDK v3 error with this code, as the client raises it. */
function awsError(name: string, message = name): Error {
  return new DynamoDBServiceException({ name, message, $fault: "client", $metadata: { httpStatusCode: 400 } });
}

/**
 * DynamoDB's answer to a mark of an item a Go backstop has claimed: the
 * transaction cancelled by the update's condition, with the item (ALL_OLD),
 * from libs's own run.
 */
function liveLease(): Error {
  const s = libs.scenarios.find((x: { name: string }) => x.name === "live-lease-waits-then-gives-up");
  const cancel = s.calls[0].error;
  expect(cancel.CancellationReasons[1].Item.lease.M.owner.S).toBe("spawn-ttl-reaper/us-east-1");
  return new TransactionCanceledException({ message: cancel.message, $metadata: {}, CancellationReasons: cancel.CancellationReasons });
}

/**
 * A fresh marker after one failed mark of scope with err, as Go's in-package
 * fixture helper (SpawnTSFailure) makes one of Go's marker: whether its fail
 * refused the launch, and whether a region's table is then skipped ms after
 * the failure. fail and skipped are the marker's own, private.
 */
function failedOnce(scope: string, err: unknown) {
  const t0 = Date.UTC(2026, 11, 5, 17, 0, 0);
  const m = new LifecycleMarker({ factory: () => undefined, now: () => t0 }) as unknown as {
    fail(scope: string, err: unknown, sleptMs: number): TeardownRunningError | undefined;
    skipped(region: string, now: number): boolean;
  };
  const refuses = m.fail(scope, err, 0) !== undefined;
  return { refuses, skipped: (region: string, ms: number) => m.skipped(region, t0 + ms) };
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
    expect(CALL_TIMEOUT_MS).toBe(spawn.callTimeoutMs);
    expect(UNREACHABLE_FOR_MS).toBe(spawn.unreachableForMs);
    // Go's footprint.NamePattern, as compiled: ^(?:…)$.
    expect(SPAWN_INSTANCE_PROFILE.source).toBe(spawn.instanceProfilePattern);
  });

  it("marks what Go's launch marks (LaunchScopes): global only for spawn's instance profile", () => {
    for (const r of spawn.launchScopes) {
      expect([r.region, r.profile, launchScopes(r.region, r.profile)]).toStrictEqual([r.region, r.profile, r.scopes]);
    }
    expect(launchScopes("us-west-2", undefined)).toStrictEqual(["us-west-2"]);
  });

  it("judges a profile ARN by its name (spawn-ts takes an ARN; Go only a name)", () => {
    expect(usesSpawnIAM("arn:aws:iam::435415984226:instance-profile/spored-instance-profile")).toBe(true);
    expect(usesSpawnIAM("arn:aws:iam::435415984226:instance-profile/team/spawn-instance-job-1")).toBe(true);
    expect(usesSpawnIAM("arn:aws-us-gov:iam::123456789012:instance-profile/SPORED-INSTANCE-PROFILE")).toBe(true);
    expect(usesSpawnIAM("arn:aws:iam::435415984226:instance-profile/spored-instance-profile/x")).toBe(false);
    expect(usesSpawnIAM("arn:aws:iam::435415984226:instance-profile/my-team-profile")).toBe(false);
    expect(usesSpawnIAM("arn:aws:iam::435415984226:instance-profile")).toBe(false);
  });

  it("classifies each failed mark as Go does, and does what Go's fail does with it", () => {
    // Go's errors, in spawn-ts's form: a WaitError from LifecycleClient, or
    // what a bounded table call rejects with (asUnreachable, as Go's mark
    // applies unreachable) under the client's LifecycleError: an SDK error, a
    // network failure as Node or a browser raises it, the call timeout.
    const forms = (r: { scope: string; error: { wait?: string; owner?: string; code?: string; message?: string; net?: string } }): unknown[] => {
      const e = r.error;
      const wrap = (cause: unknown) => new LifecycleError(`lifecycle: mark tool#spawn#${r.scope} active`, asUnreachable(cause));
      const node = (message: string, code: string, syscall: string) =>
        wrap(Object.assign(new Error(message), { code, syscall, $metadata: { attempts: 3 } }));
      if (e.wait) return [new WaitError(TOOL, r.scope, 600_000, e.wait, e.owner, e.owner ? "2026-12-05T16:59:00.000Z" : undefined)];
      if (e.code) return [wrap(awsError(e.code, e.message))];
      switch (e.net) {
        case "timeout":
          return [wrap(new UnreachableError(`lifecyclemark: DynamoDB did not answer within ${CALL_TIMEOUT_MS / 1000}s`))];
        case "dns":
          return [
            node(`getaddrinfo ENOTFOUND dynamodb.${r.scope}.amazonaws.com`, "ENOTFOUND", "getaddrinfo"),
            node(`getaddrinfo EAI_AGAIN dynamodb.${r.scope}.amazonaws.com`, "EAI_AGAIN", "getaddrinfo"),
            wrap(new TypeError("Failed to fetch")),
            wrap(new TypeError("NetworkError when attempting to fetch resource.")),
            wrap(new TypeError("Load failed")),
          ];
        case "dial":
          return [
            node("connect ECONNREFUSED 52.94.0.1:443", "ECONNREFUSED", "connect"),
            node("connect ETIMEDOUT 52.94.0.1:443", "ETIMEDOUT", "connect"),
            node("connect EHOSTUNREACH 52.94.0.1:443", "EHOSTUNREACH", "connect"),
          ];
        case "read":
          return [node("read ECONNRESET", "ECONNRESET", "read"), node("write EPIPE", "EPIPE", "write")];
      }
      return [new LifecycleError(e.message!)];
    };
    expect(spawn.failures.length).toBeGreaterThan(0);
    for (const r of spawn.failures) {
      for (const err of forms(r)) {
        const kind = failureKind(err);
        const effect = FAILURE_EFFECTS[kind];
        const skipped = r.afterMs.map((ms: number) => ms < effect.skipMs);
        expect([r.error, String(err), kind, effect.refuses, skipped]).toStrictEqual([r.error, String(err), r.kind, r.refuses, r.skipped]);
        // What the marker's own fail then skips: the table, another of its
        // partition (an outright rejection of the credentials), and one of
        // another partition (never).
        const f = failedOnce(r.scope, err);
        const at = (region: string) => r.afterMs.map((ms: number) => f.skipped(region, ms));
        expect([r.error, String(err), f.refuses, at(tableRegion(r.scope)), at(r.other), at(r.otherPartition)]).toStrictEqual([
          r.error,
          String(err),
          r.refuses,
          r.skipped,
          r.otherSkipped,
          r.otherPartitionSkipped,
        ]);
      }
    }
    // The vectors hold both reaches: a rejection that stops its partition,
    // and none that stops another partition.
    expect(spawn.failures.some((r: { otherSkipped: boolean[] }) => r.otherSkipped.every(Boolean))).toBe(true);
    expect(spawn.failures.every((r: { otherPartitionSkipped: boolean[] }) => !r.otherPartitionSkipped.some(Boolean))).toBe(true);
    // A TypeError that is a bug, not a fetch, is not the table being
    // unreachable, and nor is a failure outside a table call (a lazy chunk).
    expect(failureKind(new LifecycleError("x", asUnreachable(new TypeError("Cannot read properties of undefined (reading 'fetch')"))))).toBe(
      "other",
    );
    expect(failureKind(new TypeError("Failed to fetch dynamically imported module"))).toBe("other");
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

  it("agrees on which errors reject the credentials, and how far (CredentialsRejected)", () => {
    expect(spawn.credentialRejection.length).toBeGreaterThan(0);
    for (const r of spawn.credentialRejection) {
      const c = credentialRejection(new LifecycleError("lifecycle: mark tool#spawn#us-west-2 active", awsError(r.code)));
      expect([r, c !== undefined, c !== undefined && !c.partitionWide]).toStrictEqual([r, r.rejected, r.regionOnly]);
    }
  });

  it("puts each region in Go's partition (partitionOf)", () => {
    for (const r of spawn.partitionOf) expect([r.region, partitionOf(r.region)]).toStrictEqual([r.region, r.partition]);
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
function world(
  answer: (region: string, key: string, n: number) => unknown | Promise<unknown>,
  opts: { callTimeoutMs?: number } = {},
) {
  const calls: { region: string; key: string }[] = [];
  const deletes: string[] = [];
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
        deleteItem: async () => {
          deletes.push(region);
          return {};
        },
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
    callTimeoutMs: opts.callTimeoutMs,
  });
  return { calls, deletes, marker, logger, slept, advance: (ms: number) => (clock += ms) };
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

  it("resolves on a refusal, logs one line per table, and a refusal of one table doesn't stop the other", async () => {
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

  for (const code of [
    "ExpiredTokenException",
    "ExpiredToken",
    "InvalidSignatureException",
    "IncompleteSignatureException",
    "MissingAuthenticationTokenException",
  ]) {
    it(`credentials AWS rejects outright (${code}) stop the rest of their partition, not another partition (#153)`, async () => {
      const w = world((region) => (partitionOf(region) === "aws" ? awsError(code, "rejected") : undefined));
      // The first aws table rejects them: the rest of that mark, and every
      // later one in the partition, asks no other aws table.
      for (const scopes of [["eu-west-1", SCOPE_GLOBAL], ["eu-west-2"], ["ap-south-1", SCOPE_GLOBAL]]) {
        await expect(w.marker.mark(dev, scopes[0], scopes)).resolves.toBeUndefined();
      }
      // For the provider's life, not a window.
      w.advance(UNREACHABLE_FOR_MS + CACHE_FOR_MS);
      await w.marker.mark(dev, "us-west-2", both);
      // Another partition's tables never knew them, and are still asked.
      await w.marker.mark(dev, "us-gov-west-1", ["us-gov-west-1"]);
      expect(w.calls).toStrictEqual([
        { region: "eu-west-1", key: "tool#spawn#eu-west-1" },
        { region: "us-gov-west-1", key: "tool#spawn#us-gov-west-1" },
      ]);
      const warns = w.logger.warn.mock.calls.map(([m]) => m as string);
      expect(warns).toHaveLength(1);
      expect(warns[0]).toMatch(
        new RegExp(`^lifecyclemark: could not mark spawn active in eu-west-1: AWS rejected these credentials \\(${code}\\): .*any table in the aws partition`),
      );
      expect(warns[0]).not.toContain(USER_POLICY);
    });
  }

  for (const code of ["UnrecognizedClientException", "InvalidClientTokenId"]) {
    it(`a region that does not know the credentials (${code}) stops only its own table (#153)`, async () => {
      // An opt-in region the account has not enabled, or a global-STS session
      // token there: us-west-2 and the global scope still know them.
      const w = world((region) => (region === "ap-east-1" ? awsError(code, "The security token included in the request is invalid.") : undefined));
      await expect(w.marker.mark(dev, "ap-east-1", ["ap-east-1", "us-west-2", SCOPE_GLOBAL])).resolves.toBeUndefined();
      expect(w.calls).toStrictEqual([
        { region: "ap-east-1", key: "tool#spawn#ap-east-1" },
        { region: "us-west-2", key: "tool#spawn#us-west-2" },
        { region: "us-east-1", key: "tool#spawn#global" },
      ]);
      // ap-east-1 is not asked again; another region still is.
      await w.marker.mark(dev, "ap-east-1", ["ap-east-1", "eu-west-1"]);
      expect(w.calls.map((c) => c.region)).toStrictEqual(["ap-east-1", "us-west-2", "us-east-1", "eu-west-1"]);
      const warns = w.logger.warn.mock.calls.map(([m]) => m as string);
      expect(warns).toHaveLength(1);
      expect(warns[0]).toMatch(
        /^lifecyclemark: could not mark spawn active in ap-east-1: the region does not know these credentials .*an opt-in region.*other regions are still marked/,
      );
      expect(warns[0]).not.toMatch(/any table in the|AWS rejected/);
      expect(warns[0]).not.toContain(USER_POLICY);
    });
  }

  it("a rejection by the global table stops only its own partition: us-east-1 not knowing GovCloud keys leaves GovCloud marked", async () => {
    for (const [code, awsToo] of [
      ["UnrecognizedClientException", false],
      ["ExpiredTokenException", true],
    ] as const) {
      const w = world((region) => (region === CONTROL_REGION ? awsError(code) : undefined));
      // The partition unknown, so the global scope is tried, once.
      const unknown = { accountId: "123456789012", partition: "" };
      await w.marker.mark(unknown, "", [SCOPE_GLOBAL]);
      await w.marker.mark(unknown, "", [SCOPE_GLOBAL]);
      await w.marker.mark(unknown, "", ["us-gov-west-1"]);
      await w.marker.mark(unknown, "", ["eu-west-1"]);
      expect([code, w.calls.map((c) => c.region)]).toStrictEqual([
        code,
        awsToo ? ["us-east-1", "us-gov-west-1"] : ["us-east-1", "us-gov-west-1", "eu-west-1"],
      ]);
    }
  });

  it("reads the partition from the caller's ARN first, then the region, then the scopes (#153)", async () => {
    // The ARN is the credentials' own; a region says where a call is signed.
    expect(globalReachableFor("us-east-1", ["us-gov-west-1", SCOPE_GLOBAL], "aws-us-gov")).toBe(false);
    expect(globalReachableFor("us-gov-west-1", ["us-gov-west-1", SCOPE_GLOBAL], "aws")).toBe(true);
    expect(globalReachableFor("", ["us-gov-west-1", SCOPE_GLOBAL], "aws")).toBe(true);
    // No ARN: the region, before the scopes.
    expect(globalReachableFor("us-east-1", ["us-gov-west-1", SCOPE_GLOBAL], "")).toBe(true);
    expect(globalReachableFor("us-gov-west-1", ["us-east-1", SCOPE_GLOBAL], "")).toBe(false);
    // Neither: the first regional scope; with none, it is tried.
    expect(globalReachableFor("", [SCOPE_GLOBAL, "cn-north-1"], "")).toBe(false);
    expect(globalReachableFor("", [SCOPE_GLOBAL], "")).toBe(true);
    // And so a mark: GovCloud credentials with a us-east-1 region don't send
    // the global mark to us-east-1, and aws credentials with a GovCloud
    // region do.
    const gov = world(() => undefined);
    await gov.marker.mark({ accountId: "123456789012", partition: "aws-us-gov" }, "us-east-1", ["us-gov-west-1", SCOPE_GLOBAL]);
    expect(gov.calls.map((c) => c.key)).toStrictEqual(["tool#spawn#us-gov-west-1"]);
    const commercial = world(() => undefined);
    await commercial.marker.mark(dev, "us-gov-west-1", ["us-west-2", SCOPE_GLOBAL]);
    expect(commercial.calls.map((c) => c.key)).toStrictEqual(["tool#spawn#us-west-2", "tool#spawn#global"]);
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

  it("resolves on a refusal, and a logger that throws can't skip the global scope", async () => {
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

  it("waits on a Go-written item with a live lease for Go's 10 minutes, then refuses the launch (#150)", async () => {
    // The answer DynamoDB gives a mark of a Go backstop's claimed item: the
    // transaction cancelled by the update's condition, with the item (ALL_OLD).
    const w = world((region) => (region === "us-west-2" ? liveLease() : undefined));
    const err = await w.marker.mark(dev, "us-west-2", both).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TeardownRunningError);
    expect(err).toMatchObject({
      name: "TeardownRunningError",
      scope: "us-west-2",
      blocker: "lease",
      waitedMs: 600_000,
      owner: "spawn-ttl-reaper/us-east-1",
      heartbeat: "2026-12-05T16:59:00.123Z",
    });
    expect((err as TeardownRunningError).cause).toBeInstanceOf(WaitError);
    expect((err as Error).message).toBe(
      "a teardown is running in us-west-2: it holds spawn's lifecycle lease (spawn-ttl-reaper/us-east-1, heartbeat " +
        "2026-12-05T16:59:00.123Z), and this launch waited 600s for it. spawn-ts will not launch while the teardown runs, " +
        "as it may delete spawn's resources in us-west-2 that this launch uses, such as a spawn key pair: try again once " +
        "it has finished",
    );
    // An attempt at 0 s and every 10 s to 600 s; the global scope after it is
    // not marked.
    expect(w.calls.filter((c) => c.region === "us-west-2")).toHaveLength(61);
    expect(w.calls.filter((c) => c.region === "us-east-1")).toHaveLength(0);
    expect(w.slept.reduce((a, b) => a + b, 0)).toBe(600_000);
    expect(w.slept.every((ms) => ms === 10_000)).toBe(true);
    // The wait is said once, past 30 s. The refusal is the rejection, so its
    // line is debug, naming the teardown and what it may delete.
    expect(w.logger.warn.mock.calls.map(([m]) => m)).toStrictEqual([
      expect.stringMatching(/^waiting for a teardown that holds spawn's lifecycle lease in us-west-2 before launching/),
    ]);
    expect(w.logger.debug.mock.calls.map(([m]) => m)).toContainEqual(
      expect.stringMatching(
        /a teardown is running in us-west-2 right now: it holds spawn's lifecycle lease \(spawn-ttl-reaper\/us-east-1, heartbeat 2026-12-05T16:59:00\.123Z\), through all of the 600s this launch waited\. The launch is refused.*may delete spawn's resources in us-west-2/,
      ),
    );
  });

  it("refuses at once, without waiting again, while the teardown that refused a mark still holds the lease", async () => {
    let held = true;
    const w = world((region) => (region === "us-west-2" && held ? liveLease() : undefined));
    const first = await w.marker.mark(dev, "us-west-2", ["us-west-2"]).catch((e: unknown) => e);
    expect(first).toBeInstanceOf(TeardownRunningError);
    expect(w.calls).toHaveLength(61);
    const slept = w.slept.length;
    // Still held: one attempt, no sleep, the same refusal, no new line.
    const again = await w.marker.mark(dev, "us-west-2", ["us-west-2"]).catch((e: unknown) => e);
    expect(again).toBe(first);
    expect(w.calls).toHaveLength(62);
    expect(w.slept).toHaveLength(slept);
    expect(w.logger.warn).toHaveBeenCalledTimes(1);
    // The teardown has finished: the mark goes through, and is cached.
    held = false;
    await expect(w.marker.mark(dev, "us-west-2", ["us-west-2"])).resolves.toBeUndefined();
    await w.marker.mark(dev, "us-west-2", ["us-west-2"]);
    expect(w.calls).toHaveLength(63);
  });

  it("after a refusal, waits as usual for a table the teardown deleted to be created again", async () => {
    let tx = 0;
    let describes = 0;
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
    let clock = Date.UTC(2026, 11, 5, 17, 0, 0);
    const m = new LifecycleMarker({
      logger,
      now: () => clock,
      sleep: async (ms) => void (clock += ms),
      factory: () => ({
        // A teardown holds the lease through the first mark's wait (61
        // attempts), then deletes the table: the next mark finds none.
        transactWriteItems: async () => {
          tx++;
          if (tx <= 61) throw liveLease();
          if (tx === 62) throw awsError("ResourceNotFoundException");
          return {};
        },
        describeTable: async () =>
          describes++ === 0 ? Promise.reject(awsError("ResourceNotFoundException")) : { Table: { TableStatus: describes > 3 ? "ACTIVE" : "CREATING" } },
        createTable: async () => ({ TableDescription: { TableStatus: "CREATING" } }),
        deleteItem: async () => ({}),
      }),
    });
    await expect(m.mark(dev, "us-west-2", ["us-west-2"])).rejects.toBeInstanceOf(TeardownRunningError);
    await expect(m.mark(dev, "us-west-2", ["us-west-2"])).resolves.toBeUndefined();
    expect(tx).toBe(63);
    expect(describes).toBe(4);
  });

  it("refuses on the closing sentinel of a teardown deleting the table, all through the wait", async () => {
    const s = libs.scenarios.find((x: { name: string }) => x.name === "live-sentinel-waits");
    const cancel = s.calls[0].error;
    expect(cancel.CancellationReasons[0].Item.pk.S).toBe("table#closing");
    const w = world((region) =>
      region === "us-east-1"
        ? new TransactionCanceledException({ message: cancel.message, $metadata: {}, CancellationReasons: cancel.CancellationReasons })
        : undefined,
    );
    const err = await w.marker.mark(dev, "us-west-2", both).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TeardownRunningError);
    expect(err).toMatchObject({ scope: SCOPE_GLOBAL, blocker: "sentinel", waitedMs: 600_000, owner: undefined });
    expect((err as Error).message).toBe(
      "a teardown is running in the global scope (us-east-1): it is deleting spawn's lifecycle table there, and this " +
        "launch waited 600s for it. spawn-ts will not launch while the teardown runs, as it may delete the IAM instance " +
        "profile this launch runs on: try again once it has finished",
    );
    // The region was marked first; the live closer's sentinel is never removed.
    expect(w.calls[0]).toStrictEqual({ region: "us-west-2", key: "tool#spawn#us-west-2" });
    expect(w.calls.filter((c) => c.region === "us-east-1")).toHaveLength(61);
    expect(w.deletes).toStrictEqual([]);
    expect(w.logger.warn.mock.calls.map(([m]) => m)).toStrictEqual([
      expect.stringMatching(/^waiting for a teardown that is deleting the lifecycle table for the global scope \(us-east-1\)/),
    ]);
  });

  it("launches when the wait runs out on anything but a teardown (a write conflict)", async () => {
    const conflict = () =>
      new TransactionCanceledException({
        message: "cancelled",
        $metadata: {},
        CancellationReasons: [{ Code: "None" }, { Code: "TransactionConflict" }],
      });
    const w = world((region) => (region === "us-west-2" ? conflict() : undefined));
    await expect(w.marker.mark(dev, "us-west-2", both)).resolves.toBeUndefined();
    expect(w.calls.filter((c) => c.region === "us-west-2")).toHaveLength(61);
    expect(w.logger.warn.mock.calls.map(([m]) => m)).toContainEqual(
      expect.stringMatching(/gave up marking spawn active in us-west-2: .*waiting on conflict.*The launch goes on/),
    );
  });

  it("bounds the whole mark at 10 minutes: a second blocked scope gets one attempt, not 10 more minutes", async () => {
    // The region's wait runs out on contention (not a refusal); global's
    // teardown is then met with what is left of the budget: nothing.
    const w = world((region) =>
      region === "us-west-2"
        ? new TransactionCanceledException({
            message: "cancelled",
            $metadata: {},
            CancellationReasons: [{ Code: "None" }, { Code: "TransactionConflict" }],
          })
        : liveLease(),
    );
    const err = await w.marker.mark(dev, "us-west-2", both).catch((e: unknown) => e);
    expect(w.slept.reduce((a, b) => a + b, 0)).toBe(600_000);
    expect(w.calls.filter((c) => c.region === "us-west-2")).toHaveLength(61);
    // Global: its one attempt, then a second at once that gives up.
    expect(w.calls.filter((c) => c.region === "us-east-1")).toHaveLength(2);
    expect(err).toBeInstanceOf(TeardownRunningError);
    expect(err).toMatchObject({ scope: SCOPE_GLOBAL, blocker: "lease", waitedMs: 0 });
    expect((err as Error).message).toMatch(
      /in the global scope \(us-east-1\): .*this launch's wait was already spent on another scope.*the IAM instance profile this launch runs on/,
    );
  });

  it("gives the second scope what the first left of the budget", async () => {
    // The region's teardown lets go after 4 minutes; the global one never does.
    const w = world((region, _k, n) => (region === "us-west-2" && n > 25 ? undefined : liveLease()));
    const err = await w.marker.mark(dev, "us-west-2", both).catch((e: unknown) => e);
    expect(w.calls.filter((c) => c.region === "us-west-2")).toHaveLength(26);
    expect(w.slept.reduce((a, b) => a + b, 0)).toBe(600_000);
    expect(err).toMatchObject({ name: "TeardownRunningError", scope: SCOPE_GLOBAL, waitedMs: 350_000 });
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
  it("launches on a refusal, throttling or a network failure, and says so once each", async () => {
    const answers: Record<string, () => Error> = {
      "us-west-2": () => awsError("AccessDeniedException", "denied"),
      "eu-west-1": () => awsError("ThrottlingException", "Rate exceeded"),
      "ap-south-1": () =>
        Object.assign(new Error("getaddrinfo ENOTFOUND dynamodb.ap-south-1.amazonaws.com"), { code: "ENOTFOUND", syscall: "getaddrinfo" }),
    };
    const w = world((region) => answers[region]?.());
    for (const r of Object.keys(answers)) await expect(w.marker.mark(dev, r, [r])).resolves.toBeUndefined();
    const warns = w.logger.warn.mock.calls.map(([m]) => m as string);
    expect(warns).toHaveLength(3);
    expect(warns[0]).toMatch(/in us-west-2 in the shared-account lifecycle lease.*denied.*the launch goes on/);
    expect(warns[1]).toMatch(/could not mark spawn active in eu-west-1: .*Rate exceeded.*The launch goes on/);
    expect(warns[2]).toMatch(/could not reach the lease for ap-south-1 within 5s: .*ENOTFOUND.*The launch goes on.*for 10 minutes/);
    // Throttling is passing: asked again at once. A refusal is not asked again;
    // an unreachable table not within its window.
    for (const r of Object.keys(answers)) await w.marker.mark(dev, r, [r]);
    expect(w.calls.map((c) => c.region)).toStrictEqual(["us-west-2", "eu-west-1", "ap-south-1", "eu-west-1"]);
  });

  it("skips a table it could not reach within the call timeout for 10 minutes, then asks again", async () => {
    let hang = true;
    const w = world(() => (hang ? new Promise<never>(() => undefined) : undefined), { callTimeoutMs: 20 });
    // The region's call hangs past the bound; global, another table, is still marked.
    await expect(w.marker.mark(dev, "us-west-2", ["us-west-2"])).resolves.toBeUndefined();
    expect(w.calls).toHaveLength(1);
    expect(w.logger.warn.mock.calls.map(([m]) => m)).toStrictEqual([
      expect.stringMatching(/^lifecyclemark: could not reach the lease for us-west-2 within 5s: .*did not answer within 0.02s/),
    ]);
    hang = false;
    w.advance(UNREACHABLE_FOR_MS - 1);
    await w.marker.mark(dev, "us-west-2", both);
    // Within the window the region's table is skipped; global's is not.
    expect(w.calls.map((c) => c.region)).toStrictEqual(["us-west-2", "us-east-1"]);
    w.advance(1);
    await w.marker.mark(dev, "us-west-2", both);
    expect(w.calls.map((c) => c.region)).toStrictEqual(["us-west-2", "us-east-1", "us-west-2"]);
  });

  it("an unreachable control region skips the regional scope that shares its table", async () => {
    const w = world((region) =>
      region === "us-east-1" ? Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED", syscall: "connect" }) : undefined,
    );
    await w.marker.mark(dev, "us-west-2", both);
    await w.marker.mark(dev, "us-east-1", ["us-east-1", SCOPE_GLOBAL]);
    expect(w.calls.map((c) => c.key)).toStrictEqual(["tool#spawn#us-west-2", "tool#spawn#global"]);
  });

  it("refuses a caller that joined a mark still waiting on a teardown once its own wait runs out", async () => {
    // eu-west-1's mark runs out on contention, spending the caller's budget;
    // us-west-2's is another caller's, parked on a teardown's lease.
    let parked!: () => void;
    const isParked = new Promise<void>((r) => (parked = r));
    let first = true;
    let clock = Date.UTC(2026, 11, 5, 17, 0, 0);
    const conflict = new TransactionCanceledException({
      message: "cancelled",
      $metadata: {},
      CancellationReasons: [{ Code: "None" }, { Code: "TransactionConflict" }],
    });
    const m = new LifecycleMarker({
      logger: { debug: vi.fn(), warn: vi.fn() },
      now: () => clock,
      sleep: (ms, signal) => {
        if (!first) return Promise.resolve(void (clock += ms));
        first = false;
        parked();
        return new Promise((_res, rej) => signal?.addEventListener("abort", () => rej(signal.reason), { once: true }));
      },
      factory: (region) => ({
        transactWriteItems: async () => {
          throw region === "us-west-2" ? liveLease() : conflict;
        },
        describeTable: async () => ({ Table: { TableStatus: "ACTIVE" } }),
        createTable: async () => ({}),
        deleteItem: async () => ({}),
      }),
    });
    const ac = new AbortController();
    const owner = m.mark(dev, "us-west-2", ["us-west-2"], ac.signal);
    await isParked;
    const joiner = await m.mark(dev, "eu-west-1", ["eu-west-1", "us-west-2"]).catch((e: unknown) => e);
    expect(joiner).toBeInstanceOf(TeardownRunningError);
    expect(joiner).toMatchObject({ scope: "us-west-2", blocker: "lease", owner: undefined });
    ac.abort();
    await expect(owner).resolves.toBeUndefined();
  });

  it("an abort during a call that hangs resolves at once and is not taken for an unreachable table", async () => {
    let answer: "hang" | "ok" = "hang";
    const w = world(() => (answer === "hang" ? new Promise<never>(() => undefined) : undefined), { callTimeoutMs: 60_000 });
    const ac = new AbortController();
    const done = w.marker.mark(dev, "us-west-2", ["us-west-2"], ac.signal);
    await new Promise((r) => setTimeout(r, 5));
    ac.abort();
    await expect(done).resolves.toBeUndefined();
    expect(w.logger.warn).not.toHaveBeenCalled();
    // Not skipped: the next mark asks again at once.
    answer = "ok";
    await w.marker.mark(dev, "us-west-2", ["us-west-2"]);
    expect(w.calls).toHaveLength(2);
  });
});
