import { z } from 'zod';

export const MAX_INTEREST = 120;

export const markQualificationSchema = z
  .strictObject({ interest: z.string().trim().min(1).max(MAX_INTEREST), wants_schedule: z.boolean(), wants_price: z.boolean() })
  .refine((b) => b.wants_schedule || b.wants_price, { message: 'marca si quiere saber horarios, precios o ambos', path: ['wants_schedule'] });
export type MarkQualificationDto = z.infer<typeof markQualificationSchema>;
