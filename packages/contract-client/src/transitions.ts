/**
 * Expected-state transition validation for escrow lifecycle actions.
 *
 * The contract exposes four lifecycle states: `Funded`, `Disbursed`,
 * `Refunded`, and `Disputed`. This module computes the expected next state for
 * a requested action and rejects actions that are not valid for the current
 * state before a transaction is built or submitted.
 */

import type { EscrowContractState } from "./index";

/** String values of the contract's escrow lifecycle states. */
export type EscrowStatusValue = "Funded" | "Disbursed" | "Refunded" | "Disputed";

/** Minimal escrow shape required to validate a state transition. */
export interface Escrow {
  /** Current on-chain lifecycle status of the escrow. */
  status: EscrowContractState | EscrowStatusValue | string;
  /** Additional escrow fields are ignored by transition validation. */
  [key: string]: unknown;
}

/**
 * Actions that can change an escrow's lifecycle state.
 *
 * Aliases are accepted so callers can pass either the SDK helper name or the
 * contract method name.
 */
export type EscrowActionType =
  | "release"
  | "release_to_anchor"
  | "refund"
  | "claim_refund"
  | "dispute"
  | "resolve_dispute";

/** Requested action, as a string or an object with a `type` or `action` field. */
export type EscrowAction =
  | EscrowActionType
  | { type: EscrowActionType }
  | { action: EscrowActionType };

/** Result returned for a valid expected transition. */
export interface EscrowStateTransition {
  /** Normalized current status. */
  from: EscrowStatusValue;
  /** Expected status after the action completes. */
  to: EscrowStatusValue;
  /** Canonical action name. */
  action: EscrowActionType;
  /** True because only valid transitions are returned by `validateTransition`. */
  valid: true;
  /** Explicit state diff for callers that display or log the expected change. */
  diff: {
    previousStatus: EscrowStatusValue;
    nextStatus: EscrowStatusValue;
  };
}

const STATUS_VALUES: readonly EscrowStatusValue[] = [
  "Funded",
  "Disbursed",
  "Refunded",
  "Disputed",
];

const ACTION_ALIASES: Record<string, EscrowActionType> = {
  release: "release",
  release_to_anchor: "release",
  releasetoanchor: "release",
  refund: "refund",
  claim_refund: "refund",
  claimrefund: "refund",
  dispute: "dispute",
  raise_dispute: "dispute",
  raisedispute: "dispute",
  resolve_dispute: "resolve_dispute",
  resolvedispute: "resolve_dispute",
  resolve: "resolve_dispute",
};

const TRANSITIONS: Record<
  EscrowStatusValue,
  Partial<Record<EscrowActionType, EscrowStatusValue>>
> = {
  Funded: {
    release: "Disbursed",
    refund: "Refunded",
    dispute: "Disputed",
    resolve_dispute: "Disputed",
  },
  Disputed: {
    resolve_dispute: "Disbursed",
    release: "Disbursed",
  },
  Disbursed: {},
  Refunded: {},
};

function normalizeStatus(status: unknown): EscrowStatusValue | null {
  if (typeof status !== "string") {
    return null;
  }
  const normalized = status.trim().toLowerCase();
  const match = STATUS_VALUES.find((value) => value.toLowerCase() === normalized);
  return match ?? null;
}

function normalizeAction(action: unknown): EscrowActionType | null {
  let raw: unknown = action;
  if (action && typeof action === "object") {
    const candidate = action as { type?: unknown; action?: unknown };
    raw = candidate.type ?? candidate.action;
  }
  if (typeof raw !== "string") {
    return null;
  }
  const key = raw.trim().toLowerCase();
  return ACTION_ALIASES[key] ?? null;
}

/**
 * Returns the expected next status for an action without throwing.
 *
 * @param currentStatus - Current escrow status, case-insensitive.
 * @param action - Requested action name or action object.
 * @returns The expected next status, or `null` when the action is invalid for
 *   the current state.
 */
export function expectedTransitionStatus(
  currentStatus: unknown,
  action: unknown
): EscrowStatusValue | null {
  const from = normalizeStatus(currentStatus);
  const normalizedAction = normalizeAction(action);
  if (!from || !normalizedAction) {
    return null;
  }
  return TRANSITIONS[from][normalizedAction] ?? null;
}

/**
 * Validates that an action is allowed for the escrow's current state.
 *
 * @param current - Escrow whose `status` identifies the current state.
 * @param action - Requested action name or action object.
 * @returns The validated state transition and explicit state diff.
 * @throws {Error} If the status or action is unknown, or if the action is not
 *   valid for the current state. The error message contains the current status
 *   and the list of allowed actions.
 */
export function validateTransition(
  current: Escrow,
  action: EscrowAction
): EscrowStateTransition {
  if (!current || typeof current !== "object") {
    throw new Error("Current escrow state is required to validate a transition");
  }

  const from = normalizeStatus(current.status);
  if (!from) {
    throw new Error(
      `Unknown escrow status: ${String(current.status)}. Expected one of ${STATUS_VALUES.join(", ")}.`
    );
  }

  const normalizedAction = normalizeAction(action);
  if (!normalizedAction) {
    throw new Error(
      `Unknown escrow action: ${JSON.stringify(action)}. Expected one of release, refund, dispute, or resolve_dispute.`
    );
  }

  const to = TRANSITIONS[from][normalizedAction];
  if (!to) {
    const allowed = Object.keys(TRANSITIONS[from]);
    const allowedText =
      allowed.length > 0 ? allowed.join(", ") : "no actions (terminal state)";
    throw new Error(
      `Invalid transition: cannot ${normalizedAction} an escrow in ${from} state. Allowed actions: ${allowedText}.`
    );
  }

  return {
    from,
    to,
    action: normalizedAction,
    valid: true,
    diff: {
      previousStatus: from,
      nextStatus: to,
    },
  };
}
