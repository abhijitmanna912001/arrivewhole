// One rule for every Stripe create in the gate: never blindly create again
// after an uncertain response.
//
// 1. Before creating, look the object up (recover). If it exists, use it.
// 2. Persist "started" with a stable idempotency key BEFORE calling Stripe.
// 3. On success persist "done" with the object id.
// 4. On a definite rejection persist "failed"; a later attempt uses a new
//    key (bounded to MAX_ATTEMPTS).
// 5. On an uncertain outcome (timeout, 5xx, 429, conflict) persist "uncertain".
//    The next run looks the object up first, and only re-sends with the SAME
//    idempotency key while that key is younger than 23 hours (Stripe keeps
//    keys for at least 24 hours). Older than that: stop for a human.
import type { StripeFailure } from "../../lib/stripe-safety.ts";
import type { GateState } from "./state.ts";

export const SAME_KEY_RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;
export const MAX_ATTEMPTS = 3;

export class ManualRecoveryRequired extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ManualRecoveryRequired";
  }
}

export class GateStepFailed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GateStepFailed";
  }
}

export function idempotencyKeyFor(runId: string, step: string, attempt: number): string {
  const base = `arrivewhole-gate-${runId}-${step}`;
  return attempt > 1 ? `${base}-a${attempt}` : base;
}

export type CreateStepDeps<T> = {
  now: () => Date;
  persist: (state: GateState) => Promise<void>;
  /** Finds an object this step may already have created, or null. */
  recover: () => Promise<T | null>;
  create: (idempotencyKey: string) => Promise<T>;
  idOf: (value: T) => string;
  classify: (error: unknown) => StripeFailure;
};

export type CreateStepResult = {
  objectId: string;
  how: "already-done" | "recovered" | "created";
};

export async function runCreateStep<T>(
  state: GateState,
  step: string,
  deps: CreateStepDeps<T>,
): Promise<CreateStepResult> {
  const existing = state.steps[step];
  if (existing?.status === "done" && existing.objectId) {
    return { objectId: existing.objectId, how: "already-done" };
  }

  const markRecovered = async (value: T): Promise<CreateStepResult> => {
    const objectId = deps.idOf(value);
    state.steps[step] = {
      status: "done",
      idempotencyKey: existing?.idempotencyKey ?? idempotencyKeyFor(state.runId, step, 1),
      attempt: existing?.attempt ?? 0,
      startedAt: existing?.startedAt ?? deps.now().toISOString(),
      finishedAt: deps.now().toISOString(),
      objectId,
      note: "found by lookup; not created again",
    };
    await deps.persist(state);
    return { objectId, how: "recovered" };
  };

  // Always look first: the state file may be behind what Stripe has.
  const found = await deps.recover();
  if (found) return markRecovered(found);

  let attempt: number;
  let key: string;
  let startedAt: string;
  if (existing && (existing.status === "started" || existing.status === "uncertain")) {
    const age = deps.now().getTime() - Date.parse(existing.startedAt);
    if (!(age >= 0 && age < SAME_KEY_RETRY_WINDOW_MS)) {
      throw new ManualRecoveryRequired(
        `Step ${step} had an uncertain outcome ${existing.startedAt}, its idempotency key may have expired, ` +
          "and no matching object was found. Check the Stripe Dashboard by hand before doing anything else.",
      );
    }
    attempt = existing.attempt;
    key = existing.idempotencyKey;
    startedAt = existing.startedAt;
  } else {
    attempt = (existing?.attempt ?? 0) + 1;
    if (attempt > MAX_ATTEMPTS) {
      throw new ManualRecoveryRequired(`Step ${step} failed ${MAX_ATTEMPTS} times. Stop and review the errors.`);
    }
    key = idempotencyKeyFor(state.runId, step, attempt);
    startedAt = deps.now().toISOString();
  }

  state.steps[step] = { status: "started", idempotencyKey: key, attempt, startedAt };
  await deps.persist(state);

  try {
    const created = await deps.create(key);
    const objectId = deps.idOf(created);
    state.steps[step] = {
      status: "done",
      idempotencyKey: key,
      attempt,
      startedAt,
      finishedAt: deps.now().toISOString(),
      objectId,
    };
    await deps.persist(state);
    return { objectId, how: "created" };
  } catch (error) {
    const failure = deps.classify(error);
    const definite = failure.kind === "REJECTED" || failure.kind === "AUTH" || failure.kind === "NOT_FOUND";
    state.steps[step] = {
      status: definite ? "failed" : "uncertain",
      idempotencyKey: key,
      attempt,
      startedAt,
      finishedAt: deps.now().toISOString(),
      note: `${failure.kind}${failure.code ? ` ${failure.code}` : ""}: ${failure.message}`,
    };
    await deps.persist(state);
    throw new GateStepFailed(
      definite
        ? `Step ${step} was rejected by Stripe (${failure.kind}). Nothing was created. ${failure.message}`
        : `Step ${step} has an uncertain outcome (${failure.kind}). Re-run the same command: it looks the object up first and retries with the same idempotency key.`,
    );
  }
}
