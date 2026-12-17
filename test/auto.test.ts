import { describe, expect, test } from "bun:test";
import { AutoSync } from "../src/auto";
import { PULL_INTERVAL_MS } from "../src/paths";

describe("AutoSync", () => {
  test("a stable dirty fingerprint across 2 ticks triggers local once", async () => {
    const cycles: string[] = [];
    const auto = new AutoSync({
      fingerprint: async () => "config.yml:1:2",
      lastFetchAt: async () => undefined,
      cycle: async t => {
        cycles.push(t);
      },
      now: () => Date.now(),
    });
    await auto.tick();
    expect(cycles).toEqual([]);
    await auto.tick();
    expect(cycles).toEqual(["local"]);
  });

  test("a changing fingerprint triggers nothing", async () => {
    const cycles: string[] = [];
    let n = 0;
    const auto = new AutoSync({
      fingerprint: async () => `fp${n++}`,
      lastFetchAt: async () => undefined,
      cycle: async t => {
        cycles.push(t);
      },
      now: () => Date.now(),
    });
    await auto.tick();
    await auto.tick();
    await auto.tick();
    expect(cycles).toEqual([]);
  });

  test("clean with a stale lastFetchAt triggers periodic; a fresh one triggers nothing", async () => {
    const cycles: string[] = [];
    let lastFetch = Date.now() - PULL_INTERVAL_MS - 1000;
    const auto = new AutoSync({
      fingerprint: async () => "",
      lastFetchAt: async () => lastFetch,
      cycle: async t => {
        cycles.push(t);
      },
      now: () => Date.now(),
    });
    await auto.tick();
    expect(cycles).toEqual(["periodic"]);
    lastFetch = Date.now();
    await auto.tick();
    expect(cycles).toEqual(["periodic"]);
  });

  test("an overlapping tick is skipped", async () => {
    let fpCalls = 0;
    const { promise: gate, resolve: release } = Promise.withResolvers<string>();
    const cycles: string[] = [];
    const auto = new AutoSync({
      fingerprint: async () => {
        fpCalls++;
        return gate;
      },
      lastFetchAt: async () => Date.now(),
      cycle: async t => {
        cycles.push(t);
      },
      now: () => Date.now(),
    });
    const t1 = auto.tick();
    const t2 = auto.tick();
    release("x");
    await Promise.all([t1, t2]);
    expect(fpCalls).toBe(1);
    expect(cycles).toEqual([]);
  });
});