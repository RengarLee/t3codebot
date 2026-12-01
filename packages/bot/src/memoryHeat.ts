export const MEMORY_HALF_LIFE_DAYS = 30;

/** `HEAT_SQL` for code that already holds a row; a test pins the two equal. */
export function heatOf(
  row: {
    readonly pinned: boolean;
    readonly uses: number;
    readonly lastUsedAt: string | null;
    readonly createdAt: string;
  },
  now: string,
): number {
  if (row.pinned) return Number.POSITIVE_INFINITY;
  const days = (Date.parse(now) - Date.parse(row.lastUsedAt ?? row.createdAt)) / 86_400_000;
  return (1 + Math.log(1 + row.uses)) * 0.5 ** (days / MEMORY_HALF_LIFE_DAYS);
}
