import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { EscrowContractState } from "./index";
import {
  expectedTransitionStatus,
  validateTransition,
  type Escrow,
  type EscrowAction,
  type EscrowStatusValue,
} from "./transitions";

const escrowWith = (status: EscrowContractState): Escrow => ({ status });

describe("escrow state diff validator", () => {
  test("validates all valid Funded transitions", () => {
    const cases: Array<[EscrowAction, EscrowStatusValue]> = [
      ["release", "Disbursed"],
      ["release_to_anchor", "Disbursed"],
      ["refund", "Refunded"],
      ["claim_refund", "Refunded"],
      ["dispute", "Disputed"],
    ];

    for (const [action, expected] of cases) {
      const result = validateTransition(
        escrowWith(EscrowContractState.Funded),
        action
      );
      assert.strictEqual(result.from, "Funded");
      assert.strictEqual(result.to, expected);
      assert.strictEqual(result.diff.previousStatus, "Funded");
      assert.strictEqual(result.diff.nextStatus, expected);
      assert.strictEqual(result.valid, true);
    }
  });

  test("accepts object actions and case-insensitive statuses", () => {
    const release = validateTransition(
      { status: "funded" },
      { type: "release" }
    );
    assert.strictEqual(release.to, "Disbursed");

    const resolve = validateTransition(
      { status: EscrowContractState.Disputed },
      { action: "resolve_dispute" }
    );
    assert.strictEqual(resolve.to, "Disbursed");
  });

  test("validates Disputed resolution transitions", () => {
    assert.strictEqual(
      validateTransition(escrowWith(EscrowContractState.Disputed), "resolve_dispute").to,
      "Disbursed"
    );
    assert.strictEqual(
      validateTransition(escrowWith(EscrowContractState.Disputed), "release").to,
      "Disbursed"
    );
  });

  test("rejects invalid transitions from every state with a descriptive error", () => {
    const statuses: EscrowContractState[] = [
      EscrowContractState.Funded,
      EscrowContractState.Disbursed,
      EscrowContractState.Refunded,
      EscrowContractState.Disputed,
    ];
    const actions: EscrowAction[] = [
      "release",
      "refund",
      "dispute",
      "resolve_dispute",
    ];
    const allowed = new Set([
      "Funded:release",
      "Funded:refund",
      "Funded:dispute",
      "Funded:resolve_dispute",
      "Disputed:resolve_dispute",
      "Disputed:release",
    ]);

    for (const status of statuses) {
      for (const action of actions) {
        const expected = allowed.has(`${status}:${action}`);
        if (expected) {
          assert.doesNotThrow(() => validateTransition({ status }, action));
        } else {
          assert.throws(
            () => validateTransition({ status }, action),
            (error: unknown) =>
              error instanceof Error &&
              error.message.includes("Invalid transition") &&
              error.message.includes(status) &&
              error.message.includes(String(action))
          );
        }
      }
    }
  });

  test("terminal states reject all actions", () => {
    for (const status of [
      EscrowContractState.Disbursed,
      EscrowContractState.Refunded,
    ]) {
      for (const action of ["release", "refund", "dispute", "resolve_dispute"] as const) {
        assert.throws(
          () => validateTransition({ status }, action),
          /terminal state/
        );
      }
    }
  });

  test("rejects unknown statuses and unknown actions", () => {
    assert.throws(
      () => validateTransition({ status: "Settled" }, "release"),
      /Unknown escrow status/
    );
    assert.throws(
      () => validateTransition(escrowWith(EscrowContractState.Funded), "release_all" as never),
      /Unknown escrow action/
    );
    assert.throws(
      () => validateTransition(escrowWith(EscrowContractState.Funded), { type: "nope" as never }),
      /Unknown escrow action/
    );
  });

  test("expectedTransitionStatus returns null for invalid inputs", () => {
    assert.strictEqual(expectedTransitionStatus("Funded", "release"), "Disbursed");
    assert.strictEqual(expectedTransitionStatus("Refunded", "release"), null);
    assert.strictEqual(expectedTransitionStatus("Unknown", "release"), null);
    assert.strictEqual(expectedTransitionStatus("Funded", "unknown"), null);
  });
});
