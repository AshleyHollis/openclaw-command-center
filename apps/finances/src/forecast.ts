// Fictional opening balance on 1 January 2027. All arithmetic uses AUD cents.
export const available = 347_500;
export const surplus = 90_000;
export const horizons = [3, 6, 12] as const;
export type Horizon = typeof horizons[number];

const months = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

export function forecast(horizon: Horizon) {
  const growth = surplus * horizon;
  const end = available + growth;
  const series = months.slice(0, horizon).map((month, index) => ({
    month,
    cents: available + surplus * (index + 1),
  }));
  return { growth, end, endMonth: months[horizon - 1], series };
}
