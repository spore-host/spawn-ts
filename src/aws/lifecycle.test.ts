// LifecycleClient beyond the Go fixtures (lifecycle.contract.test.ts holds the
// requests): its errors, its abort, and the string and time rules it shares
// with libs.

import { describe, it, expect } from "vitest";
import { DynamoDBServiceException, ConditionalCheckFailedException, TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import {
  LifecycleClient,
  LifecycleError,
  NoLeaseClientError,
  compareStored,
  formatCreated,
  formatTime,
  tableTags,
  type LifecycleApi,
} from "./lifecycle.js";

const T0 = Date.UTC(2026, 11, 5, 17, 0, 0, 123);

function awsError(name: string, message = name): Error {
  return new DynamoDBServiceException({ name, message, $fault: "client", $metadata: {} });
}

function sentinelCancel(since?: Record<string, string>) {
  const item: Record<string, unknown> = { pk: { S: "table#closing" } };
  if (since) item.since = since;
  return new TransactionCanceledException({
    message: "cancelled",
    $metadata: {},
    CancellationReasons: [{ Code: "ConditionalCheckFailed", Item: item as never }, { Code: "None" }],
  });
}

function api(over: Partial<LifecycleApi>): LifecycleApi {
  return {
    transactWriteItems: async () => ({}),
    describeTable: async () => ({ Table: { TableStatus: "ACTIVE" } }),
    createTable: async () => ({ TableDescription: { TableStatus: "ACTIVE" } }),
    deleteItem: async () => ({}),
    ...over,
  };
}

function client(a: LifecycleApi | undefined, extra: Partial<ConstructorParameters<typeof LifecycleClient>[0]> = {}) {
  let clock = T0;
  return new LifecycleClient({
    api: () => a,
    controlRegion: "us-east-1",
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    ...extra,
  });
}

const notFound = () => Object.assign(awsError("ResourceNotFoundException"), {});

describe("LifecycleClient.markActive", () => {
  it("refuses a tool or scope with no value or a #, and global with no control region", async () => {
    const c = client(api({}));
    await expect(c.markActive("", "us-west-2")).rejects.toThrow(/invalid tool/);
    await expect(c.markActive("spawn", "a#b")).rejects.toThrow(/invalid scope/);
    await expect(client(api({}), { controlRegion: undefined }).markActive("spawn", "global")).rejects.toThrow(
      /needs a control region/,
    );
  });

  it("rejects with NoLeaseClientError when there is no client for the region", async () => {
    await expect(client(undefined).markActive("spawn", "us-west-2")).rejects.toBeInstanceOf(NoLeaseClientError);
  });

  it("wraps an API error, keeping it as the cause", async () => {
    const denied = awsError("AccessDeniedException", "no");
    const err = await client(api({ transactWriteItems: async () => Promise.reject(denied) }))
      .markActive("spawn", "us-west-2")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LifecycleError);
    expect((err as LifecycleError).cause).toBe(denied);
    expect((err as Error).message).toBe("lifecycle: mark tool#spawn#us-west-2 active: no");
  });

  it("refuses a table in a status it cannot wait for, and a describe with no table", async () => {
    const tx = async () => Promise.reject(notFound());
    await expect(
      client(api({ transactWriteItems: tx, describeTable: async () => ({ Table: { TableStatus: "ARCHIVED" } }) })).markActive(
        "spawn",
        "us-west-2",
      ),
    ).rejects.toThrow('lifecycle: spore-host-lifecycle in us-west-2 is "ARCHIVED"');
    await expect(
      client(api({ transactWriteItems: tx, describeTable: async () => ({}) })).markActive("spawn", "us-west-2"),
    ).rejects.toThrow('is ""');
  });

  it("fails when the table cannot be created (other than a lost race)", async () => {
    const err = await client(
      api({
        transactWriteItems: async () => Promise.reject(notFound()),
        describeTable: async () => Promise.reject(notFound()),
        createTable: async () => Promise.reject(awsError("AccessDeniedException", "no CreateTable")),
      }),
    )
      .markActive("spawn", "us-west-2")
      .catch((e: unknown) => e);
    expect((err as Error).message).toBe("lifecycle: create spore-host-lifecycle in us-west-2: no CreateTable");
    expect((err as LifecycleError).cause).toMatchObject({ name: "AccessDeniedException" });
  });

  it("takes a sentinel whose since is not a string for a dead closer's, and removes it", async () => {
    let n = 0;
    const deletes: unknown[] = [];
    await client(
      api({
        transactWriteItems: async () => (n++ === 0 ? Promise.reject(sentinelCancel({ N: "1" })) : {}),
        deleteItem: async (input) => void deletes.push(input),
      }),
    ).markActive("spawn", "us-west-2");
    expect(deletes).toHaveLength(1);
    expect(n).toBe(2);
  });

  it("goes on at once when the stale sentinel it would remove is already gone", async () => {
    let n = 0;
    const slept: number[] = [];
    await client(
      api({
        transactWriteItems: async () => (n++ === 0 ? Promise.reject(sentinelCancel()) : {}),
        // Gone already: the condition fails with no item.
        deleteItem: async () => Promise.reject(new ConditionalCheckFailedException({ message: "gone", $metadata: {} })),
      }),
      { sleep: async (ms) => void slept.push(ms) },
    ).markActive("spawn", "us-west-2");
    expect(n).toBe(2);
    expect(slept).toStrictEqual([]);
  });

  it("fails when the stale sentinel cannot be removed", async () => {
    await expect(
      client(
        api({
          transactWriteItems: async () => Promise.reject(sentinelCancel()),
          deleteItem: async () => Promise.reject(awsError("AccessDeniedException", "no DeleteItem")),
        }),
      ).markActive("spawn", "us-west-2"),
    ).rejects.toThrow("lifecycle: remove stale closing sentinel: no DeleteItem");
  });

  it("rejects with the signal's reason, before any call when already aborted", async () => {
    let calls = 0;
    const a = api({ transactWriteItems: async () => void calls++ });
    const ac = new AbortController();
    ac.abort(new Error("stop"));
    await expect(client(a).markActive("spawn", "us-west-2", ac.signal)).rejects.toThrow("stop");
    expect(calls).toBe(0);
  });

  it("rejects with the signal's reason when aborted while it waits, and makes no more calls", async () => {
    let calls = 0;
    const live = new TransactionCanceledException({
      message: "cancelled",
      $metadata: {},
      CancellationReasons: [{ Code: "None" }, { Code: "ConditionalCheckFailed" }],
    });
    const ac = new AbortController();
    const c = new LifecycleClient({
      api: () =>
        api({
          transactWriteItems: async () => {
            calls++;
            setTimeout(() => ac.abort(), 0);
            throw live;
          },
        }),
    });
    const err = await c.markActive("spawn", "us-west-2", ac.signal).catch((e: unknown) => e);
    expect((err as Error).name).toBe("AbortError");
    expect(calls).toBe(1);
  });

  it("rejects with the signal's reason when aborted mid-request", async () => {
    const ac = new AbortController();
    const reason = new Error("caller gave up");
    const c = client(
      api({
        // As the SDK does: the request rejects with its own AbortError.
        transactWriteItems: (_input, signal) =>
          new Promise((_res, rej) => {
            signal?.addEventListener("abort", () => rej(Object.assign(new Error("Request aborted"), { name: "AbortError" })));
            ac.abort(reason);
          }),
      }),
    );
    await expect(c.markActive("spawn", "us-west-2", ac.signal)).rejects.toBe(reason);
  });
});

describe("the stored forms libs uses", () => {
  it("formats times at millisecond width in UTC, and the created tag to the second", () => {
    expect(formatTime(T0)).toBe("2026-12-05T17:00:00.123Z");
    expect(formatTime(Date.UTC(2026, 0, 1))).toBe("2026-01-01T00:00:00.000Z");
    expect(formatCreated(T0)).toBe("2026-12-05T17:00:00Z");
  });

  it("compares stored strings by code point, as DynamoDB's UTF-8 bytes order", () => {
    // U+FFFF sorts before U+10000 in UTF-8; JavaScript's < says the opposite.
    expect("\u{10000}" < "\uFFFF").toBe(true);
    expect(compareStored("\uFFFF", "\u{10000}")).toBeLessThan(0);
    expect(compareStored("2026-12-05T17:00:00.123Z", "2026-12-05T17:00:00.124Z")).toBeLessThan(0);
    expect(compareStored("a", "a")).toBe(0);
    expect(compareStored("ab", "a")).toBeGreaterThan(0);
  });

  it("tags the table with no Role tag, and leaves out an empty scope", () => {
    const t = tableTags("", T0, "spawn-ts");
    expect(t).not.toHaveProperty("spore-host:scope");
    expect(t).not.toHaveProperty("spore-host:role");
    expect(t["spore-host:managed-by"]).toBe("spore-host");
  });
});
