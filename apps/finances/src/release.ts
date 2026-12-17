// The baseline is compiled separately for the rollback exercise.
export const layout: 'A' | 'B' = import.meta.env.MODE === 'baseline' ? 'A' : 'B';
