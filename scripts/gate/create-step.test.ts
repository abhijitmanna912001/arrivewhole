// Unit tests of the recovery rules with stand-in functions. These never touch
// Stripe and say nothing about how Stripe behaves; only the sandbox run does.
import { describe, expect, it } from "vitest";
import { classifyStripeError } from "../../lib/stripe-safety.ts";
import {
  GateStepFailed,
  ManualRecoveryRequired,
  idempotencyKeyFor,
  runCreateStep,
  type CreateStepDeps,
} from "./create-step.ts";
import { newGateState, type GateState } from "./state.ts";

const T0 = new Date("2026-12-11T10:00:00Z");

function deps(overrides: Partial<CreateStepDeps<{ id: string }>> = {}) {
  const calls = { create: [] as string[], persisted: 0 };
  const d: CreateStepDeps<{ id: string }> = {
    now: () => T0,
    persist: async () => {
      calls.persisted += 1;
    },
    recover: async () => null,
    create: async (key) => {
      calls.create.push(key);
      return { id: "obj_1" };
    },
    idOf: (value) => value.id,
    classify: classifyStripeError,
    ...overrides,
  };
  return { d, calls };
}

function state(): GateState {
  return newGateState("run-1", "success", T0);
}

describe("runCreateStep", () => {
  it("creates once with a stable key and records done", async () => {
    const s = state();
    const { d, calls } = deps();
    expect(await runCreateStep(s, "customer", d)).toEqual({ objectId: "obj_1", how: "created" });
    expect(calls.create).toEqual([idempotencyKeyFor("run-1", "customer", 1)]);
    expect(s.steps.customer.status).toBe("done");
    expect(calls.persisted).toBe(2); // started, then done
  });

  it("does nothing when the step is already done", async () => {
    const s = state();
    s.steps.customer = { status: "done", idempotencyKey: "k", attempt: 1, startedAt: T0.toISOString(), objectId: "obj_9" };
    const { d, calls } = deps();
    expect(await runCreateStep(s, "customer", d)).toEqual({ objectId: "obj_9", how: "already-done" });
    expect(calls.create).toEqual([]);
  });

  it("uses an object found by lookup instead of creating another", async () => {
    const s = state();
    const { d, calls } = deps({ recover: async () => ({ id: "obj_found" }) });
    expect(await runCreateStep(s, "customer", d)).toEqual({ objectId: "obj_found", how: "recovered" });
    expect(calls.create).toEqual([]);
  });

  it("marks an uncertain outcome and retries later with the SAME key", async () => {
    const s = state();
    const failing = deps({
      create: async () => {
        throw { type: "StripeConnectionError", message: "timeout" };
      },
    });
    await expect(runCreateStep(s, "customer", failing.d)).rejects.toBeInstanceOf(GateStepFailed);
    expect(s.steps.customer.status).toBe("uncertain");
    const firstKey = s.steps.customer.idempotencyKey;

    const retry = deps();
    await runCreateStep(s, "customer", retry.d);
    expect(retry.calls.create).toEqual([firstKey]);
  });

  it("refuses to re-send after the idempotency window has passed", async () => {
    const s = state();
    s.steps.customer = {
      status: "uncertain",
      idempotencyKey: "k",
      attempt: 1,
      startedAt: new Date(T0.getTime() - 24 * 60 * 60 * 1000).toISOString(),
    };
    const { d, calls } = deps();
    await expect(runCreateStep(s, "customer", d)).rejects.toBeInstanceOf(ManualRecoveryRequired);
    expect(calls.create).toEqual([]);
  });

  it("uses a new key after a definite rejection, up to a bound", async () => {
    const s = state();
    const keys: string[] = [];
    const rejecting = deps({
      create: async (key) => {
        keys.push(key);
        throw { type: "StripeInvalidRequestError", statusCode: 400, message: "bad param" };
      },
    });
    await expect(runCreateStep(s, "customer", rejecting.d)).rejects.toThrow(/rejected/);
    expect(s.steps.customer.status).toBe("failed");
    await expect(runCreateStep(s, "customer", rejecting.d)).rejects.toThrow(/rejected/);
    await expect(runCreateStep(s, "customer", rejecting.d)).rejects.toThrow(/rejected/);
    expect(keys).toEqual([
      idempotencyKeyFor("run-1", "customer", 1),
      idempotencyKeyFor("run-1", "customer", 2),
      idempotencyKeyFor("run-1", "customer", 3),
    ]);
    await expect(runCreateStep(s, "customer", rejecting.d)).rejects.toBeInstanceOf(ManualRecoveryRequired);
  });
});
