// ---------------------------------------------------------------------------
// Analytics Engine helpers for A/B testing
// ---------------------------------------------------------------------------

/** Shape of a data point written to Analytics Engine */
export interface AnalyticsDataPoint {
  indexes: string[];
  blobs: string[];
  doubles: number[];
}

/**
 * Build an Analytics Engine data point for an impression event.
 * @param experimentId - The experiment ID
 * @param variant - The assigned variant name
 * @param sessionId - Hashed session identifier (no PII)
 * @returns Data point ready for env.ANALYTICS.writeDataPoint()
 */
export function buildImpressionDataPoint(
  experimentId: string,
  variant: string,
  sessionId: string,
): AnalyticsDataPoint {
  return {
    indexes: [experimentId],
    blobs: [variant, "impression", sessionId],
    doubles: [1],
  };
}

/**
 * Build an Analytics Engine data point for a conversion event.
 * @param experimentId - The experiment ID
 * @param variant - The assigned variant name
 * @param eventType - The conversion metric (e.g. "contact-form-submit")
 * @param sessionId - Hashed session identifier (no PII)
 * @returns Data point ready for env.ANALYTICS.writeDataPoint()
 */
export function buildConversionDataPoint(
  experimentId: string,
  variant: string,
  eventType: string,
  sessionId: string,
): AnalyticsDataPoint {
  return {
    indexes: [experimentId],
    blobs: [variant, eventType, sessionId],
    doubles: [1],
  };
}

/** Sanitize an experiment ID to alphanumeric + hyphens only */
function sanitizeId(value: string): string {
  return value.replace(/[^a-zA-Z0-9-]/g, "");
}

/**
 * Build an Analytics Engine SQL query that counts events per variant and
 * event type for one experiment. `events` sums `_sample_interval` so it stays
 * correct if Cloudflare samples at high traffic volumes; `sessions` counts
 * distinct session labels (blob3), so one visitor reporting a goal many times
 * is one conversion.
 * @param experimentId - The experiment ID to query
 * @param lookbackDays - Number of days to look back (default 14)
 * @returns SQL string for the Analytics Engine SQL API (JSON output)
 */
export function buildConversionQuery(
  experimentId: string,
  lookbackDays = 14,
): string {
  const safeId = sanitizeId(experimentId);
  const safeDays = Math.max(1, Math.floor(lookbackDays));
  return `SELECT
  blob1 AS variant,
  blob2 AS event,
  SUM(_sample_interval) AS events,
  count(DISTINCT blob3) AS sessions
FROM anglesite_events
WHERE index1 = '${safeId}'
  AND timestamp > NOW() - INTERVAL '${safeDays}' DAY
GROUP BY variant, event
FORMAT JSON`;
}

/** One row of the `buildConversionQuery` result. Counts may arrive as strings. */
export interface EventCountRow {
  variant: string;
  event: string;
  events: number | string;
  /** Distinct session labels among those events. */
  sessions?: number | string;
}

/** Per-variant totals, in the experiment's own variant order. */
export interface VariantCounts {
  name: string;
  impressions: number;
  conversions: number;
}

/**
 * Fold query rows into per-variant totals. Impressions are events (one is
 * written per assigned visitor). Conversions are distinct sessions that
 * reported `metric` — not raw events — so repeat reports don't inflate the
 * rate, and they are capped at impressions. Variants with no rows report zeros.
 * @param rows - `data` from the Analytics Engine SQL API response
 * @param variants - The experiment's variant names (control first)
 * @param metric - The experiment's goal name
 */
export function tallyVariantCounts(
  rows: EventCountRow[],
  variants: string[],
  metric: string,
): VariantCounts[] {
  return variants.map((name) => {
    const count = (event: string, column: "events" | "sessions") =>
      rows
        .filter((row) => row.variant === name && row.event === event)
        .reduce((sum, row) => sum + (Number(row[column] ?? row.events) || 0), 0);
    const impressions = Math.round(count("impression", "events"));
    return {
      name,
      impressions,
      conversions: Math.min(Math.round(count(metric, "sessions")), impressions),
    };
  });
}
