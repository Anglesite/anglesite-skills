// ---------------------------------------------------------------------------
// Experiment history — the long-term record of concluded A/B tests
// ---------------------------------------------------------------------------
//
// Outcomes live in `experiments-history.json` at the project root: a JSON
// array, newest first, committed with the site. The skill reads it to ground
// new hypotheses in what already worked ("What have we learned?").

/** The record of one concluded experiment. */
export interface ExperimentOutcome {
  experimentId: string;
  name: string;
  page: string;
  metric: string;
  hypothesis: string;
  controlCopy: string;
  variantCopy: string;
  /** A variant name, "control", or "inconclusive". */
  winner: string;
  /** Per-variant totals at the time the test ended; empty if they could not be read. */
  results: { name: string; impressions: number; conversions: number }[];
  startedAt: string;
  concludedAt: string;
  notes: string;
}

/**
 * Parse the contents of `experiments-history.json`.
 * @param content - File contents, or "" when the file does not exist yet
 * @throws Error when the file is not a JSON array
 */
export function parseHistory(content: string): ExperimentOutcome[] {
  if (content.trim() === "") return [];
  const parsed: unknown = JSON.parse(content);
  if (!Array.isArray(parsed)) {
    throw new Error("experiments-history.json must be a JSON array");
  }
  return parsed as ExperimentOutcome[];
}

/**
 * Add an outcome to the history, newest first. Recording the same experiment
 * again (same id and start date) replaces the earlier record.
 */
export function addOutcome(
  history: ExperimentOutcome[],
  outcome: ExperimentOutcome,
): ExperimentOutcome[] {
  const others = history.filter(
    (entry) =>
      !(entry.experimentId === outcome.experimentId && entry.startedAt === outcome.startedAt),
  );
  return [outcome, ...others];
}

/** Serialize the history for writing back to disk. */
export function serializeHistory(history: ExperimentOutcome[]): string {
  return `${JSON.stringify(history, null, 2)}\n`;
}
