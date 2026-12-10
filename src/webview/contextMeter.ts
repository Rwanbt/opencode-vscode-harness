import type { ContextInspectDTO } from './protocol';

export const CONTEXT_GROUPS = ['system', 'tools', 'messages'] as const;
export type ContextGroup = (typeof CONTEXT_GROUPS)[number];
type Usage = ContextInspectDTO['usage'];

const nonNegative = (n: number | undefined): number | undefined =>
  n !== undefined && Number.isFinite(n) && n >= 0 ? n : undefined;
const positive = (n: number | undefined): number | undefined => n && n > 0 && Number.isFinite(n) ? n : undefined;

/** Like DSH, use the measured occupancy for the total, and the breakdown only for relative widths. */
export function contextMeter(usage?: Usage, fallback?: Pick<Usage, 'tokens' | 'limit'>) {
  const tokens = nonNegative(usage?.tokens) ?? nonNegative(fallback?.tokens);
  const limit = positive(usage?.limit) ?? positive(fallback?.limit);
  const fraction = tokens !== undefined && limit !== undefined ? Math.min(1, tokens / limit) : undefined;
  const breakdown = usage?.breakdown;
  const weights = CONTEXT_GROUPS.map((kind) => ({ kind, weight: nonNegative(breakdown?.[kind]) ?? 0 }));
  const total = weights.reduce((sum, { weight }) => sum + weight, 0);
  const segments: Array<{ kind: ContextGroup | 'total'; width: number }> = [];
  if (fraction) {
    const width = fraction * 100;
    if (total > 0 && Number.isFinite(total)) {
      for (const { kind, weight } of weights) {
        if (weight > 0) segments.push({ kind, width: width * (weight / total) });
      }
    } else {
      segments.push({ kind: 'total', width });
    }
  }
  return { tokens, limit, fraction, segments };
}
