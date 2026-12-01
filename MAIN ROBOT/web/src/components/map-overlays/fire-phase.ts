export const FIRE_EXTINGUISH_DURATION_MS = 7_000;

export type FirePhase = "idle" | "tracking" | "spraying" | "out";

export interface FirePhaseState {
  fireKey: string;
  phase: FirePhase;
  sprayingStartedAt: number | null;
}

export const INITIAL_FIRE_PHASE: FirePhaseState = {
  fireKey: "",
  phase: "idle",
  sprayingStartedAt: null,
};

export function advanceFirePhase(
  current: FirePhaseState,
  fireKey: string,
  hasFire: boolean,
  isSpraying: boolean,
  now: number,
): FirePhaseState {
  if (!hasFire) return INITIAL_FIRE_PHASE;

  if (current.fireKey !== fireKey) {
    return {
      fireKey,
      phase: isSpraying ? "spraying" : "tracking",
      sprayingStartedAt: isSpraying ? now : null,
    };
  }

  if (current.phase === "out") return current;
  if (!isSpraying) return { fireKey, phase: "tracking", sprayingStartedAt: null };

  const sprayingStartedAt = current.sprayingStartedAt ?? now;
  return {
    fireKey,
    phase:
      now - sprayingStartedAt >= FIRE_EXTINGUISH_DURATION_MS
        ? "out"
        : "spraying",
    sprayingStartedAt,
  };
}

/** Key given to a fire whose signal has stopped, so a later fire at the same spot starts fresh. */
export const CLEARED_FIRE_KEY = "__cleared__";

/**
 * The fire signal disappeared. If we were putting the fire out it counts as extinguished
 * (the marker turns green and stays as a "safe" spot); otherwise the marker is simply cleared.
 */
export function completeFirePhase(current: FirePhaseState): FirePhaseState {
  if (current.phase === "spraying" || current.phase === "out") {
    return {
      fireKey: CLEARED_FIRE_KEY,
      phase: "out",
      sprayingStartedAt: current.sprayingStartedAt,
    };
  }
  return INITIAL_FIRE_PHASE;
}
