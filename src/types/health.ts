/** Health status returned by an infrastructure readiness probe. */
export interface ReadinessResult {
  ready: boolean;
  /** Short, client-safe reason when not ready. */
  reason?: string;
}

/** Named dependency probe evaluated by `GET /health/ready`. */
export interface ReadinessCheck {
  name: string;
  check: () => Promise<ReadinessResult>;
}
