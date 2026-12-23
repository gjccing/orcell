export interface ClockTimer {
  clear(): void;
}

export interface Clock {
  now(): number;
  setTimeout(callback: () => void, ms: number): ClockTimer;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout(callback, ms) {
    const handle = setTimeout(callback, ms);
    return { clear: () => clearTimeout(handle) };
  },
};
