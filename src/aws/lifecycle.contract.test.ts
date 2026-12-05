// The lifecycle lease's wire contract with Go (spawn-ts#143).
//
// src/aws/testdata/lifecycle-markactive.libs-v*.json is every request
// github.com/spore-host/libs/lifecycle's MarkActive sends, in order, with the
// answer libs's own in-memory DynamoDB (lifecycletest.Fake, which evaluates
// conditions and updates as DynamoDB does) gave it, scenario by scenario. It
// is rendered by scripts/gen-lifecycle-fixtures.sh from the published libs
// module, never edited by hand.
//
// Each scenario is replayed here: spawn-ts's LifecycleClient must send exactly
// the request libs sent (attribute names, types, expressions, keys, tags,
// every timestamp), get the answer Go got (as the SDK raises it: the real
// exception classes), sleep exactly as long, and end the same way. Same
// requests against the same item means DynamoDB leaves the same item, which a
// Go reader then judges exactly as it judges a Go mark (the fixture's
// `judged`, from lifecycle.InUse and IdleSince).

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import {
  ConditionalCheckFailedException,
  DynamoDBServiceException,
  ResourceInUseException,
  ResourceNotFoundException,
  TransactionCanceledException,
} from "@aws-sdk/client-dynamodb";
import {
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_STALE_AFTER_MS,
  DEFAULT_TABLE_POLL_INTERVAL_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  LifecycleClient,
  LifecycleError,
  SCOPE_GLOBAL,
  SENTINEL_KEY,
  TABLE_NAME,
  WaitError,
  itemKey,
  tableTags,
  type LifecycleApi,
} from "./lifecycle.js";
import { CONTROL_REGION, OWNER, TOOL } from "./lifecyclemark.js";

/** The fixture this file holds spawn-ts to. Move it with scripts/gen-lifecycle-fixtures.sh. */
const LIBS_FIXTURE = "lifecycle-markactive.libs-v0.57.0.json";

interface Call {
  op: "TransactWriteItems" | "DescribeTable" | "CreateTable" | "DeleteItem" | "Sleep";
  region?: string;
  input?: unknown;
  output?: unknown;
  error?: { name: string; message: string; CancellationReasons?: unknown[]; Item?: Record<string, unknown> };
  ms?: number;
}

interface Scenario {
  name: string;
  doc: string;
  scope: string;
  options: {
    owner: string;
    controlRegion: string;
    pollIntervalMs: number;
    waitTimeoutMs: number;
    staleAfterMs: number;
    tablePollIntervalMs: number;
  };
  startMs: number;
  calls: Call[];
  result: { ok: boolean; kind?: "wait" | "error"; blocker?: string; waitedMs?: number; owner?: string; heartbeat?: string };
  item?: Record<string, unknown>;
  judged?: { at: string; inUse: boolean; idleSince?: string }[];
}

interface Fixture {
  tool: string;
  owner: string;
  constants: {
    tableName: string;
    sentinelKey: string;
    scopeGlobal: string;
    itemKey: string;
    defaultPollIntervalMs: number;
    defaultWaitTimeoutMs: number;
    defaultStaleAfterMs: number;
    defaultTablePollMs: number;
    stateActive: string;
    tableTags: Record<string, string>;
  };
  scenarios: Scenario[];
}

const fixture: Fixture = JSON.parse(
  readFileSync(new URL(`./testdata/${LIBS_FIXTURE}`, import.meta.url), "utf8"),
);

/** The answer Go got, raised as the AWS SDK for JavaScript v3 raises it. */
function sdkError(e: NonNullable<Call["error"]>): Error {
  const base = { message: e.message, $metadata: {} };
  switch (e.name) {
    case "TransactionCanceledException":
      return new TransactionCanceledException({ ...base, CancellationReasons: e.CancellationReasons as never });
    case "ConditionalCheckFailedException":
      return new ConditionalCheckFailedException({ ...base, Item: e.Item as never });
    case "ResourceNotFoundException":
      return new ResourceNotFoundException(base);
    case "ResourceInUseException":
      return new ResourceInUseException(base);
    default:
      return new DynamoDBServiceException({ ...base, name: e.name, $fault: "client" });
  }
}

/** Replays a scenario: each call must be the next one Go made. */
function replay(s: Scenario) {
  const queue = [...s.calls];
  let clock = s.startMs;
  const next = (op: Call["op"], region?: string, input?: unknown): Call => {
    const want = queue.shift();
    expect(want, `${s.name}: an extra ${op} after Go's last call`).toBeDefined();
    expect(want!.op, `${s.name}: call ${s.calls.length - queue.length}`).toBe(op);
    if (op !== "Sleep") {
      expect(region, `${s.name}: ${op}'s region`).toBe(want!.region);
      expect(input, `${s.name}: ${op} request ${s.calls.length - queue.length}`).toStrictEqual(want!.input);
    }
    return want!;
  };
  const answer = async (c: Call) => {
    if (c.error) throw sdkError(c.error);
    return c.output as never;
  };
  const apiFor = (region: string): LifecycleApi => ({
    transactWriteItems: (input) => answer(next("TransactWriteItems", region, input)),
    describeTable: (input) => answer(next("DescribeTable", region, input)),
    createTable: (input) => answer(next("CreateTable", region, input)),
    deleteItem: (input) => answer(next("DeleteItem", region, input)),
  });
  const client = new LifecycleClient({
    api: apiFor,
    controlRegion: s.options.controlRegion,
    owner: s.options.owner,
    now: () => clock,
    sleep: async (ms) => {
      expect(next("Sleep").ms, `${s.name}: sleep`).toBe(ms);
      clock += ms;
    },
    pollIntervalMs: s.options.pollIntervalMs,
    waitTimeoutMs: s.options.waitTimeoutMs,
    staleAfterMs: s.options.staleAfterMs,
    tablePollIntervalMs: s.options.tablePollIntervalMs,
  });
  return { client, queue };
}

describe(`the lifecycle lease's wire contract with libs (${LIBS_FIXTURE})`, () => {
  it("marks as the tool Go spawn marks, named spawn-ts in the table's tags", () => {
    expect(fixture.tool).toBe(TOOL);
    expect(fixture.owner).toBe(OWNER);
  });

  it("uses libs's table, keys, scope and defaults", () => {
    const c = fixture.constants;
    expect(TABLE_NAME).toBe(c.tableName);
    expect(SENTINEL_KEY).toBe(c.sentinelKey);
    expect(SCOPE_GLOBAL).toBe(c.scopeGlobal);
    expect(itemKey(TOOL, "us-west-2")).toBe(c.itemKey);
    expect(DEFAULT_POLL_INTERVAL_MS).toBe(c.defaultPollIntervalMs);
    expect(DEFAULT_WAIT_TIMEOUT_MS).toBe(c.defaultWaitTimeoutMs);
    expect(DEFAULT_STALE_AFTER_MS).toBe(c.defaultStaleAfterMs);
    expect(DEFAULT_TABLE_POLL_INTERVAL_MS).toBe(c.defaultTablePollMs);
  });

  it("tags the table as libs's TableTags does, and never Role=service", () => {
    const t0 = fixture.scenarios[0].startMs;
    expect(tableTags("us-west-2", Math.floor(t0), OWNER)).toStrictEqual(fixture.constants.tableTags);
    expect(Object.keys(fixture.constants.tableTags)).not.toContain("spore-host:role");
  });

  it("puts the global scope in the control region Go spawn uses", () => {
    const g = fixture.scenarios.find((s) => s.scope === SCOPE_GLOBAL)!;
    expect(g.options.controlRegion).toBe(CONTROL_REGION);
    expect(new Set(g.calls.filter((c) => c.region).map((c) => c.region))).toStrictEqual(new Set([CONTROL_REGION]));
  });

  it("covers every way MarkActive ends", () => {
    const ends = new Set(fixture.scenarios.map((s) => (s.result.ok ? "ok" : `${s.result.kind}:${s.result.blocker ?? ""}`)));
    expect(ends).toStrictEqual(new Set(["ok", "wait:lease", "wait:sentinel", "wait:table", "error:"]));
  });

  for (const s of fixture.scenarios) {
    it(`${s.name}: ${s.doc}`, async () => {
      const { client, queue } = replay(s);
      const done = client.markActive(TOOL, s.scope).then(
        () => undefined,
        (err: unknown) => err,
      );
      const err = await done;
      expect(queue, `${s.name}: calls Go made that spawn-ts did not`).toStrictEqual([]);
      if (s.result.ok) {
        expect(err).toBeUndefined();
        // The item those requests leave is one a Go reader takes for in use.
        expect(s.judged?.[0]?.inUse).toBe(true);
        return;
      }
      if (s.result.kind === "wait") {
        expect(err).toBeInstanceOf(WaitError);
        const we = err as WaitError;
        expect(we.blocker).toBe(s.result.blocker);
        expect(we.waitedMs).toBe(s.result.waitedMs);
        expect(we.tool).toBe(TOOL);
        expect(we.scope).toBe(s.scope);
        expect(we.owner).toBe(s.result.owner);
        expect(we.heartbeat).toBe(s.result.heartbeat);
        return;
      }
      expect(err).toBeInstanceOf(LifecycleError);
      expect(err).not.toBeInstanceOf(WaitError);
      // What Go returned is the API error, wrapped; so is this.
      const last = s.calls[s.calls.length - 1];
      expect((err as LifecycleError).cause).toMatchObject({ name: last.error!.name });
    });
  }
});
