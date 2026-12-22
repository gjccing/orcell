export type LifecycleState = "created" | "running" | "closing" | "closed";
export type ExecutionOutcome = "succeeded" | "failed" | "cancelled" | "timed-out";

const ALLOWED: Record<LifecycleState, readonly LifecycleState[]> = {
  created: ["running", "closing"],
  running: ["closing"],
  closing: ["closed"],
  closed: [],
};

export function assertTransition(from: LifecycleState, to: LifecycleState, label: string): void {
  if (!ALLOWED[from].includes(to)) {
    throw new Error(`${label} cannot move from '${from}' to '${to}'`);
  }
}

export function isTerminalState(state: LifecycleState): boolean {
  return state === "closed";
}
