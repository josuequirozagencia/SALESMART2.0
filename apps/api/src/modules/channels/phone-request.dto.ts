import { z } from 'zod';
import { MAX_PHONE_REQUEST_TEXT } from '../conversations';

/** Ajustes de «pedir el teléfono» (ADR-81, 81.2): encender o apagar el pedido automático y, opcionalmente, un texto propio (`null` = el de siempre). */
export const phoneRequestSettingsSchema = z
  .object({
    auto_enabled: z.boolean().optional(),
    body: z.string().trim().min(1).max(MAX_PHONE_REQUEST_TEXT).nullable().optional(),
  })
  .strict()
  .refine((v) => v.auto_enabled !== undefined || v.body !== undefined, { message: 'No hay nada que cambiar' });
export type PhoneRequestSettingsDto = z.infer<typeof phoneRequestSettingsSchema>;
