/**
 * Fractional step budget per frame: accumulates speedFactor * stepsPerSecond * frameDt, runs the
 * whole steps (at most `max`) and keeps the fraction, so the average matches real time exactly.
 * The accumulator is clamped to `max`, so a slow GPU never builds up a backlog.
 */
export class StepClock {
  private acc = 0;
  constructor(private readonly max = 64) {}

  next(speedFactor: number, stepsPerSecond: number, frameDt: number): number {
    this.acc = Math.min(this.max, this.acc + Math.max(0, speedFactor * stepsPerSecond * frameDt));
    const steps = Math.floor(this.acc);
    this.acc -= steps;
    return steps;
  }
}
