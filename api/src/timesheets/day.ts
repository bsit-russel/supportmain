import { z } from 'zod';

/** A real calendar date as YYYY-MM-DD (2026-02-30 matches the pattern but doesn't exist). */
export const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => {
    const time = Date.parse(`${s}T00:00:00Z`);
    return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === s;
  });
