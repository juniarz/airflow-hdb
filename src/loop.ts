/**
 * Fractional step budget per frame: accumulates speedFactor * stepsPerSecond * frameDt, runs the
 * whole steps (at most `max`) and keeps the fraction, so the average matches real time exactly.
 * The accumulator is clamped to `max`, so a slow GPU never builds up a backlog beyond one batch.
 */
export class StepClock {
  private acc = 0;
  constructor(private readonly max = 64) {}

  /** Adds this frame's time to the budget (clamped to `max` steps). */
  advance(speedFactor: number, stepsPerSecond: number, frameDt: number): void {
    this.acc = Math.min(this.max, this.acc + Math.max(0, speedFactor * stepsPerSecond * frameDt));
  }

  /** Takes the whole steps of the budget, keeping the fraction. */
  take(): number {
    const steps = Math.floor(this.acc);
    this.acc -= steps;
    return steps;
  }

  /** advance() then take(). */
  next(speedFactor: number, stepsPerSecond: number, frameDt: number): number {
    this.advance(speedFactor, stepsPerSecond, frameDt);
    return this.take();
  }
}

export interface PaceSample {
  /** Steps whose GPU batch completed in the window. */
  steps: number;
  /** Million lattice updates per second over the window. */
  mlups: number;
  /** Simulated seconds per wall second over the window. */
  realTime: number;
}

/**
 * GPU work bookkeeping for the main loop. Each submitted batch of solver steps is tracked until
 * its `onSubmittedWorkDone` resolves; no new batch may be submitted while `maxInFlight` are still
 * outstanding, so the queue cannot grow without bound on a slow GPU. Throughput is counted only
 * from completed batches, so the readouts show what the GPU actually did.
 */
export class GpuPacer {
  private outstanding = 0;
  private windowSteps = 0;
  private windowStart: number | null = null;
  private total = 0;

  constructor(private readonly maxInFlight = 2) {}

  get inFlight(): number {
    return this.outstanding;
  }

  /** Steps completed on the GPU since construction. */
  get completedSteps(): number {
    return this.total;
  }

  canSubmit(): boolean {
    return this.outstanding < this.maxInFlight;
  }

  /** A batch of `steps` steps was submitted (steps are counted when it completes). */
  submitted(_steps: number): void {
    this.outstanding++;
  }

  /** The oldest outstanding batch, of `steps` steps, completed on the GPU. */
  completed(steps: number): void {
    if (this.outstanding === 0) throw new Error('GpuPacer.completed: no batch in flight');
    this.outstanding--;
    this.windowSteps += steps;
    this.total += steps;
  }

  /**
   * Call every frame with the current time (ms). Returns the window's figures once it spans
   * at least `windowMs`, then starts a new window; otherwise null.
   */
  sample(nowMs: number, cells: number, dt: number, windowMs = 1000): PaceSample | null {
    if (this.windowStart === null) {
      this.windowStart = nowMs;
      return null;
    }
    const span = nowMs - this.windowStart;
    if (span < windowMs) return null;
    const steps = this.windowSteps;
    this.windowSteps = 0;
    this.windowStart = nowMs;
    return { steps, mlups: (cells * steps) / (span * 1000), realTime: (steps * dt) / (span / 1000) };
  }
}
