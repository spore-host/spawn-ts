// EC2Provider.launch marks the shared-account lifecycle lease before its one
// create (spawn-ts#143), and creates nothing while a teardown runs (#150).
// Hermetic: EC2 is stubbed at EC2Client.prototype.send
// as in ec2.test.ts, and the lease's DynamoDB through overrideLeaseClients (or
// DynamoDBClient.prototype.send, for the SDK adapter itself).

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  DescribeImagesCommand,
  DescribeInstanceTypesCommand,
  EC2Client,
  RunInstancesCommand,
} from "@aws-sdk/client-ec2";
import {
  DynamoDBClient,
  DynamoDBServiceException,
  TransactWriteItemsCommand,
  TransactionCanceledException,
} from "@aws-sdk/client-dynamodb";
import type { TransactWriteItemsCommandInput } from "@aws-sdk/client-dynamodb";
import { EC2Provider } from "./ec2.js";
import { overrideLeaseClients, INFRA_ACCOUNT_ID, TeardownRunningError, type LeaseClientFactory } from "./lifecyclemark.js";
import type { LifecycleApi } from "./lifecycle.js";
import type { LaunchSpec } from "../core/types.js";
import { SpawnClient } from "../core/client.js";
import { SpawnError } from "../core/errors.js";

const libs = JSON.parse(
  readFileSync(new URL("./testdata/lifecycle-markactive.libs-v0.60.0.json", import.meta.url), "utf8"),
);

/** libs's own answer, in a scenario, to a mark blocked by a teardown. */
function cancelled(scenario: "live-lease-waits-then-gives-up" | "live-sentinel-waits"): TransactionCanceledException {
  const cancel = libs.scenarios.find((s: { name: string }) => s.name === scenario).calls[0].error;
  return new TransactionCanceledException({ message: cancel.message, $metadata: {}, CancellationReasons: cancel.CancellationReasons });
}

/** Every AWS call, EC2 and lease, in order. */
let events: string[];

beforeEach(() => {
  events = [];
  vi.spyOn(EC2Client.prototype, "send").mockImplementation(async function (cmd: unknown) {
    events.push(`ec2:${(cmd as object).constructor.name}`);
    if (cmd instanceof RunInstancesCommand) return { Instances: [{ InstanceId: "i-0lease", State: { Name: "pending" } }] };
    if (cmd instanceof DescribeInstanceTypesCommand) {
      return { InstanceTypes: [{ ProcessorInfo: { SupportedArchitectures: ["x86_64"] }, MemoryInfo: { SizeInMiB: 8192 } }] };
    }
    if (cmd instanceof DescribeImagesCommand) return { Images: [] };
    return {};
  } as never);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Resolves at the first lease call after leaseClients. */
let reached: Promise<void>;

/** Lease clients whose TransactWriteItems answer as `answer` says. */
function leaseClients(answer: (region: string, key: string) => unknown | Promise<unknown> = () => undefined) {
  const made: string[] = [];
  let first!: () => void;
  reached = new Promise((r) => (first = r));
  const factory: LeaseClientFactory = (region): LifecycleApi => {
    made.push(region);
    return {
      transactWriteItems: async (input: TransactWriteItemsCommandInput) => {
        const key = input.TransactItems![1].Update!.Key!.pk.S!;
        events.push(`lease:${region}:${key}`);
        first();
        const r = await answer(region, key);
        if (r instanceof Error) throw r;
        return {};
      },
      describeTable: async () => ({ Table: { TableStatus: "ACTIVE" } }),
      createTable: async () => ({}),
      deleteItem: async () => ({}),
    };
  };
  overrideLeaseClients(() => factory);
  return made;
}

const logger = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() });

function provider(over: Partial<ConstructorParameters<typeof EC2Provider>[0]> = {}) {
  return new EC2Provider({
    region: "us-west-2",
    accessKeyId: "AKIA_TEST",
    secretAccessKey: "secret",
    identity: { accountId: "435415984226", userArn: "arn:aws:sts::435415984226:assumed-role/GitHubActions-spawn-ts-live-smoke/s" },
    // As the live smoke launches: on spawn's instance profile, a global resource.
    iamInstanceProfile: "spored-instance-profile",
    ...over,
  });
}

const spec: LaunchSpec = {
  name: "job",
  instanceType: "c6a.xlarge",
  region: "us-west-2",
  ami: "ami-12345678",
  spot: false,
  ttlMs: 4 * 3600_000,
  idleTimeoutMs: 0,
  hibernateOnIdle: false,
  idleCpuPercent: 0,
  costLimit: 0,
  onComplete: "terminate",
  completionFile: "",
  completionDelayMs: 0,
  pricePerHour: 0.153,
  sessionTimeoutMs: 0,
};

describe("EC2Provider.launch and the lifecycle lease", () => {
  it("marks the launch region and global (it runs on a profile), after every read and before RunInstances", async () => {
    leaseClients();
    await provider({ logger: logger() }).launch(spec, Date.now());
    expect(events).toStrictEqual([
      "ec2:DescribeInstanceTypesCommand",
      "lease:us-west-2:tool#spawn#us-west-2",
      "lease:us-east-1:tool#spawn#global",
      "ec2:RunInstancesCommand",
    ]);
  });

  it("marks only the launch region when the launch uses no instance profile, or one that isn't spawn's", async () => {
    leaseClients();
    await provider({ logger: logger(), iamInstanceProfile: undefined }).launch(spec, Date.now());
    await provider({ logger: logger(), iamInstanceProfile: "my-team-profile" }).launch(spec, Date.now());
    await provider({
      logger: logger(),
      iamInstanceProfile: "arn:aws:iam::435415984226:instance-profile/my-team-profile",
    }).launch(spec, Date.now());
    expect(events.filter((e) => e.startsWith("lease:"))).toStrictEqual([
      "lease:us-west-2:tool#spawn#us-west-2",
      "lease:us-west-2:tool#spawn#us-west-2",
      "lease:us-west-2:tool#spawn#us-west-2",
    ]);
    // spawn's profile, by ARN, is spawn's IAM: global too.
    events = [];
    await provider({
      logger: logger(),
      iamInstanceProfile: "arn:aws:iam::435415984226:instance-profile/spawn-instance-job-1",
    }).launch(spec, Date.now());
    expect(events.filter((e) => e.startsWith("lease:"))).toStrictEqual([
      "lease:us-west-2:tool#spawn#us-west-2",
      "lease:us-east-1:tool#spawn#global",
    ]);
  });

  it("marks once per hour per provider, not per launch", async () => {
    leaseClients();
    const p = provider({ logger: logger() });
    await p.launch(spec, Date.now());
    await p.launch({ ...spec, clientToken: "spawn-ts-second" }, Date.now());
    expect(events.filter((e) => e.startsWith("lease:"))).toHaveLength(2);
    expect(events.filter((e) => e === "ec2:RunInstancesCommand")).toHaveLength(2);
  });

  it("never marks against an emulator endpoint, when turned off, or in the infra account", async () => {
    const made = leaseClients();
    await provider({ endpoint: "http://localhost:4566" }).launch(spec, Date.now());
    await provider({ lifecycleLease: false }).launch(spec, Date.now());
    await provider({
      identity: { accountId: INFRA_ACCOUNT_ID, userArn: `arn:aws:sts::${INFRA_ACCOUNT_ID}:assumed-role/r/s` },
    }).launch(spec, Date.now());
    expect(made).toStrictEqual([]);
    expect(events.filter((e) => e.startsWith("lease:"))).toStrictEqual([]);
    expect(events.filter((e) => e === "ec2:RunInstancesCommand")).toHaveLength(3);
  });

  it("does not mark for a launch it refuses", async () => {
    leaseClients();
    await expect(provider().launch({ ...spec, spot: true, onComplete: "stop" }, Date.now())).rejects.toThrow();
    expect(events).toStrictEqual([]);
  });

  it("launches anyway when the identity may not use the lease, and says so once per table", async () => {
    leaseClients(() => new DynamoDBServiceException({ name: "AccessDeniedException", message: "nope", $fault: "client", $metadata: {} }));
    const log = logger();
    const p = provider({ logger: log });
    const inst = await p.launch(spec, Date.now());
    await p.launch({ ...spec, clientToken: "spawn-ts-second" }, Date.now());
    expect(inst.instanceId).toBe("i-0lease");
    expect(log.warn.mock.calls.map(([m]) => m)).toStrictEqual([
      expect.stringMatching(/could not mark spawn active in us-west-2 .*nope/),
      expect.stringMatching(/could not mark spawn active in the global scope \(us-east-1\) .*nope/),
    ]);
    // Both tables refused once each, never asked again.
    expect(events.filter((e) => e.startsWith("lease:"))).toStrictEqual([
      "lease:us-west-2:tool#spawn#us-west-2",
      "lease:us-east-1:tool#spawn#global",
    ]);
  });

  it("waits out a Go backstop's live lease for 10 minutes, then refuses the launch and sends no RunInstances (#150)", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 5, 17, 0, 0), toFake: ["setTimeout", "clearTimeout", "Date"] });
    leaseClients((region) => (region === "us-west-2" ? cancelled("live-lease-waits-then-gives-up") : undefined));
    const log = logger();
    let done = false;
    const launched = provider({ logger: log })
      .launch(spec, Date.now())
      .catch((e: unknown) => e)
      .finally(() => (done = true));
    // The launch reaches the lease on real I/O (its user data is gzipped), so
    // the clock moves only once it is there.
    await reached;
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    const err = await launched;
    expect(err).toBeInstanceOf(TeardownRunningError);
    expect(err).toMatchObject({ scope: "us-west-2", blocker: "lease", owner: "spawn-ttl-reaper/us-east-1", waitedMs: 600_000 });
    // Nothing created, and the global scope after the refused one not marked.
    expect(events).not.toContain("ec2:RunInstancesCommand");
    expect(events.filter((e) => e === "lease:us-west-2:tool#spawn#us-west-2")).toHaveLength(61);
    expect(events).not.toContain("lease:us-east-1:tool#spawn#global");
    expect(log.warn.mock.calls.map(([m]) => m)).toStrictEqual([
      expect.stringMatching(/^waiting for a teardown that holds spawn's lifecycle lease in us-west-2 before launching/),
    ]);
  });

  it("refuses on a teardown deleting the global table, and SpawnClient calls it TeardownRunning", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 5, 17, 0, 0), toFake: ["setTimeout", "clearTimeout", "Date"] });
    leaseClients((region) => (region === "us-east-1" ? cancelled("live-sentinel-waits") : undefined));
    const client = new SpawnClient({ provider: provider({ logger: logger() }) });
    const settled = client
      .launch({ name: "job", ttl: "1h", instanceType: "c6a.xlarge", ami: "ami-12345678" })
      .catch((e: unknown) => e);
    await reached;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const err = await settled;
    expect(err).toBeInstanceOf(SpawnError);
    expect(err).toMatchObject({ code: "TeardownRunning", aws: false, operation: "launch" });
    expect((err as SpawnError).cause).toBeInstanceOf(TeardownRunningError);
    expect((err as SpawnError).cause).toMatchObject({ scope: "global", blocker: "sentinel" });
    expect((err as Error).message).toMatch(/^a teardown is running in the global scope \(us-east-1\): it is deleting spawn's lifecycle table there/);
    expect(events).not.toContain("ec2:RunInstancesCommand");
  });

  it("a later launch is refused at once while that teardown still runs, and launches once it is done", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 5, 17, 0, 0), toFake: ["setTimeout", "clearTimeout", "Date"] });
    let tearingDown = true;
    leaseClients((region) => (region === "us-west-2" && tearingDown ? cancelled("live-lease-waits-then-gives-up") : undefined));
    const p = provider({ logger: logger() });
    const first = p.launch(spec, Date.now()).catch((e: unknown) => e);
    await reached;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(await first).toBeInstanceOf(TeardownRunningError);
    const before = events.length;
    // No waiting: the clock does not move.
    await expect(p.launch({ ...spec, clientToken: "spawn-ts-second" }, Date.now())).rejects.toBeInstanceOf(TeardownRunningError);
    expect(events.slice(before)).toStrictEqual(["ec2:DescribeInstanceTypesCommand", "lease:us-west-2:tool#spawn#us-west-2"]);
    tearingDown = false;
    const inst = await p.launch({ ...spec, clientToken: "spawn-ts-third" }, Date.now());
    expect(inst.instanceId).toBe("i-0lease");
    expect(events.slice(-3)).toStrictEqual([
      "lease:us-west-2:tool#spawn#us-west-2",
      "lease:us-east-1:tool#spawn#global",
      "ec2:RunInstancesCommand",
    ]);
  });

  it("a launch on a profile that isn't spawn's neither waits on nor is refused by a global teardown", async () => {
    leaseClients((region) => (region === "us-east-1" ? cancelled("live-lease-waits-then-gives-up") : undefined));
    const inst = await provider({ logger: logger(), iamInstanceProfile: "my-team-profile" }).launch(spec, Date.now());
    expect(inst.instanceId).toBe("i-0lease");
    expect(events).toStrictEqual(["ec2:DescribeInstanceTypesCommand", "lease:us-west-2:tool#spawn#us-west-2", "ec2:RunInstancesCommand"]);
  });

  it("launches anyway when DynamoDB throttles or can't be reached, and says so once each", async () => {
    leaseClients((region) =>
      region === "us-west-2"
        ? new DynamoDBServiceException({ name: "ThrottlingException", message: "Rate exceeded", $fault: "client", $metadata: {} })
        : Object.assign(new Error("getaddrinfo ENOTFOUND dynamodb.us-east-1.amazonaws.com"), { code: "ENOTFOUND", syscall: "getaddrinfo" }),
    );
    const log = logger();
    const p = provider({ logger: log });
    await p.launch(spec, Date.now());
    await p.launch({ ...spec, clientToken: "spawn-ts-second" }, Date.now());
    expect(events.filter((e) => e === "ec2:RunInstancesCommand")).toHaveLength(2);
    // Throttling is asked again on the next launch; the unreachable table not
    // for 10 minutes.
    expect(events.filter((e) => e.startsWith("lease:"))).toStrictEqual([
      "lease:us-west-2:tool#spawn#us-west-2",
      "lease:us-east-1:tool#spawn#global",
      "lease:us-west-2:tool#spawn#us-west-2",
    ]);
    expect(log.warn.mock.calls.map(([m]) => m)).toStrictEqual([
      expect.stringMatching(/could not mark spawn active in us-west-2: .*Rate exceeded/),
      expect.stringMatching(/could not reach the lease for the global scope \(us-east-1\) within 5s: .*ENOTFOUND/),
    ]);
  });

  it("bounds each lease call at 5 s: a table that never answers costs the launch 5 s, once", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 5, 17, 0, 0), toFake: ["setTimeout", "clearTimeout", "Date"] });
    leaseClients((region) => (region === "us-east-1" ? new Promise<never>(() => undefined) : undefined));
    const log = logger();
    const p = provider({ logger: log });
    let done = false;
    const launched = p.launch(spec, Date.now()).finally(() => (done = true));
    await reached;
    await vi.advanceTimersByTimeAsync(4_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await launched).instanceId).toBe("i-0lease");
    expect(log.warn.mock.calls.map(([m]) => m)).toStrictEqual([
      expect.stringMatching(/could not reach the lease for the global scope \(us-east-1\) within 5s: .*did not answer within 5s/),
    ]);
    // Within the window the next launch does not ask that table.
    await p.launch({ ...spec, clientToken: "spawn-ts-second" }, Date.now());
    expect(events.filter((e) => e === "lease:us-east-1:tool#spawn#global")).toHaveLength(1);
  });

  it("an abort while it waits rejects the launch and creates nothing; SpawnClient calls it Aborted", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    leaseClients(() => cancelled("live-lease-waits-then-gives-up"));
    const log = logger();
    const client = new SpawnClient({ provider: provider({ logger: log }) });
    const ac = new AbortController();
    const launched = client.launch({ name: "job", ttl: "1h", instanceType: "c6a.xlarge", ami: "ami-12345678" }, { signal: ac.signal });
    const settled = launched.catch((e: unknown) => e);
    await reached;
    await vi.advanceTimersByTimeAsync(25_000);
    // Waiting on the lease, not done with it.
    expect(events).toHaveLength(1 + 3);
    ac.abort();
    const err = await settled;
    expect(err).toBeInstanceOf(SpawnError);
    expect(err).toMatchObject({ code: "Aborted", aws: false, operation: "launch" });
    expect(events).not.toContain("ec2:RunInstancesCommand");
    // The wait was said (it passed 30 s); the abort is not a failed mark.
    expect(log.warn.mock.calls.map(([m]) => m)).toStrictEqual([
      expect.stringMatching(/^waiting for a teardown that holds spawn's lifecycle lease/),
    ]);
  });

  it("by default writes warnings to console.warn and nothing to stdout", async () => {
    const made = leaseClients(
      () => new DynamoDBServiceException({ name: "InternalServerError", message: "try again", $fault: "server", $metadata: {} }),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const out = ["log", "info", "debug"].map((m) => vi.spyOn(console, m as "log").mockImplementation(() => undefined));
    // GovCloud credentials: the partition is read from their ARN (#153).
    const gov = { accountId: "123456789012", userArn: "arn:aws-us-gov:sts::123456789012:assumed-role/r/s" };
    await provider({ region: "us-gov-west-1", identity: gov }).launch({ ...spec, region: "us-gov-west-1" }, Date.now());
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/could not mark spawn active in us-gov-west-1/);
    // The global skip outside the aws partition is a debug line: dropped.
    expect(made).toStrictEqual(["us-gov-west-1"]);
    for (const o of out) expect(o).not.toHaveBeenCalled();
  });

  it("an already-aborted launch makes no AWS call at all", async () => {
    leaseClients();
    await expect(provider().launch(spec, Date.now(), { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    expect(events).toStrictEqual([]);
  });
});

describe("the lease's SDK clients", () => {
  it("send the transaction through a DynamoDBClient in the scope's table region, with the caller's abort signal", async () => {
    overrideLeaseClients(undefined); // the real SDK factory, stubbed below at send
    const sent: { region: string; command: string; input: unknown; abortSignal?: unknown }[] = [];
    vi.spyOn(DynamoDBClient.prototype, "send").mockImplementation(async function (
      this: DynamoDBClient,
      cmd: unknown,
      opts?: { abortSignal?: unknown },
    ) {
      sent.push({
        region: await this.config.region(),
        command: (cmd as object).constructor.name,
        input: (cmd as TransactWriteItemsCommand).input,
        abortSignal: opts?.abortSignal,
      });
      return {};
    } as never);
    const ac = new AbortController();
    await provider({ logger: logger() }).launch(spec, Date.now(), { signal: ac.signal });
    expect(sent.map((s) => [s.region, s.command])).toStrictEqual([
      ["us-west-2", "TransactWriteItemsCommand"],
      ["us-east-1", "TransactWriteItemsCommand"],
    ]);
    const tx = sent[0].input as TransactWriteItemsCommandInput;
    expect(tx.TransactItems?.[1].Update?.Key).toStrictEqual({ pk: { S: "tool#spawn#us-west-2" } });
    // The shared mark's own signal, which the caller's abort ends.
    expect(sent[0].abortSignal).toBeInstanceOf(AbortSignal);
    expect(events).toContain("ec2:RunInstancesCommand");
  });
});
