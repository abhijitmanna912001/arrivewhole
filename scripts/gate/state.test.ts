import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertRunId, createGateStore, newGateState } from "./state.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "arrivewhole-gate-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("assertRunId", () => {
  it("accepts short lowercase ids and refuses path tricks", () => {
    expect(() => assertRunId("success-1")).not.toThrow();
    for (const bad of ["", "../x", "UPPER", "a/b", "a".repeat(41), "-lead"]) {
      expect(() => assertRunId(bad)).toThrow();
    }
  });
});

describe("gate store", () => {
  it("round-trips state through an atomic write and leaves no temp files", async () => {
    const store = createGateStore(dir);
    const state = newGateState("success-1", "success", new Date("2026-12-11T00:00:00Z"));
    state.ids.customerId = "cus_123";
    await store.write(state);
    expect(store.read("success-1")).toEqual(state);
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(store.listRunIds()).toEqual(["success-1"]);
  });

  it("returns null for an unknown run", () => {
    expect(createGateStore(dir).read("nothing-here")).toBeNull();
  });

  it("refuses a corrupt or mismatched state file instead of overwriting it", () => {
    const store = createGateStore(dir);
    writeFileSync(join(dir, "broken.state.json"), "{not json");
    expect(() => store.read("broken")).toThrow(/not valid JSON/);
    writeFileSync(join(dir, "other.state.json"), JSON.stringify({ version: 1, runId: "someone-else" }));
    expect(() => store.read("other")).toThrow(/unexpected shape/);
  });

  it("lets only one command hold a run lock at a time", async () => {
    const store = createGateStore(dir);
    let release!: () => void;
    const held = store.withLock("success-1", "first", () => new Promise<void>((resolve) => (release = resolve)));
    await expect(store.withLock("success-1", "second", async () => "ran")).rejects.toThrow(/holds the lock/);
    release();
    await held;
    await expect(store.withLock("success-1", "third", async () => "ran")).resolves.toBe("ran");
  });

  it("releases the lock when the command throws", async () => {
    const store = createGateStore(dir);
    await expect(
      store.withLock("success-1", "boom", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(store.inspectLock("success-1")).toBeNull();
  });

  it("does not break a lock held by a live process", async () => {
    const store = createGateStore(dir);
    writeFileSync(join(dir, "success-1.lock"), JSON.stringify({ pid: process.pid, command: "x", acquiredAt: "t" }));
    expect(store.breakStaleLock("success-1").removed).toBe(false);
  });
});
