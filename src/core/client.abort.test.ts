// A launch's AbortSignal (spawn-ts#143): `Aborted` comes from the caller's own
// signal, never from an error's name, and callers sharing a clientToken each
// abort for themselves; the shared request is abandoned only when all have.

import { describe, it, expect } from "vitest";
import { SpawnClient } from "./client.js";
import { MockProvider } from "./mock.js";
import { SpawnError, describeSpawnError, isAmbiguousLaunchError } from "./errors.js";
import type { LaunchOptions, Provider } from "./provider.js";
import type { LaunchSpec } from "./types.js";

/** A MockProvider whose launch waits for release(), or rejects with its signal's reason. */
function gated() {
  const mock = new MockProvider();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const signals: (AbortSignal | undefined)[] = [];
  const provider: Provider = Object.assign(Object.create(mock) as MockProvider, {
    async launch(spec: LaunchSpec, t: number, opts?: LaunchOptions) {
      const signal = opts?.signal;
      signals.push(signal);
      await new Promise<void>((resolve, reject) => {
        void gate.then(resolve);
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      return mock.launch(spec, t);
    },
  });
  return { provider, release, signals };
}

const input = { name: "job", ttl: "1h", clientToken: "spawn-ts-intent-1" };

describe("SpawnClient.launch with an AbortSignal", () => {
  it("codes Aborted from the caller's signal, whatever its reason", async () => {
    const c = new SpawnClient({ provider: new MockProvider() });
    const reason = new Error("the user closed the form");
    const err = await c.launch({ name: "job", ttl: "1h" }, { signal: AbortSignal.abort(reason) }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SpawnError);
    expect(err).toMatchObject({ code: "Aborted", aws: false, operation: "launch", cause: reason });
    expect((err as SpawnError).message).toContain("the user closed the form");
    expect(describeSpawnError(err as SpawnError)).toBe("Cancelled before AWS was asked to launch.");
    expect(isAmbiguousLaunchError(err)).toBe(false);
    await c.refresh();
    expect(c.list()).toStrictEqual([]);
  });

  it("codes Aborted when the provider stops on the signal mid-launch, with a custom reason", async () => {
    const g = gated();
    const c = new SpawnClient({ provider: g.provider });
    const ac = new AbortController();
    const p = c.launch({ name: "job", ttl: "1h" }, { signal: ac.signal });
    ac.abort("navigated away");
    await expect(p).rejects.toMatchObject({ code: "Aborted", cause: "navigated away" });
  });

  it("does not code an error named AbortError Aborted when the caller's signal did not abort", async () => {
    const mock = new MockProvider();
    const provider = Object.assign(Object.create(mock) as MockProvider, {
      async launch() {
        throw new DOMException("an unrelated fetch was aborted", "AbortError");
      },
    });
    const c = new SpawnClient({ provider });
    const err = await c.launch({ name: "job", ttl: "1h" }, { signal: new AbortController().signal }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "Unknown", operation: "launch" });
  });

  it("with a shared clientToken, rejects only the caller that aborted; the launch goes on for the rest", async () => {
    const g = gated();
    const c = new SpawnClient({ provider: g.provider });
    const ac = new AbortController();
    const a = c.launch(input, { signal: ac.signal });
    const b = c.launch(input);
    ac.abort();
    const err = await a.catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "Aborted" });
    expect((err as SpawnError).message).toMatch(/goes on for the 1 other caller\(s\) sharing its clientToken/);
    expect(g.signals).toHaveLength(1);
    expect(g.signals[0]!.aborted).toBe(false);
    g.release();
    await expect(b).resolves.toMatchObject({ name: "job" });
  });

  it("abandons the shared launch once every caller has aborted, and a later call starts afresh", async () => {
    const g = gated();
    const c = new SpawnClient({ provider: g.provider });
    const one = new AbortController();
    const two = new AbortController();
    const a = c.launch(input, { signal: one.signal });
    const b = c.launch(input, { signal: two.signal });
    one.abort();
    await expect(a).rejects.toMatchObject({ code: "Aborted" });
    expect(g.signals[0]!.aborted).toBe(false);
    two.abort();
    await expect(b).rejects.toMatchObject({ code: "Aborted" });
    expect(g.signals[0]!.aborted).toBe(true);
    const later = c.launch(input);
    expect(g.signals).toHaveLength(2);
    g.release();
    await expect(later).resolves.toMatchObject({ name: "job" });
  });

  it("never abandons a shared launch a caller without a signal still waits on", async () => {
    const g = gated();
    const c = new SpawnClient({ provider: g.provider });
    const b = c.launch(input);
    const ac = new AbortController();
    const a = c.launch(input, { signal: ac.signal });
    ac.abort();
    await expect(a).rejects.toMatchObject({ code: "Aborted" });
    expect(g.signals[0]!.aborted).toBe(false);
    g.release();
    await expect(b).resolves.toMatchObject({ name: "job" });
  });
});
