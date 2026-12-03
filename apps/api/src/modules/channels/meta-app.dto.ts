import { z } from 'zod';

/** El App ID de Meta (solo dígitos) y el App Secret (ASCII imprimible sin espacios: viaja en una cabecera). */
export const metaAppSchema = z
  .object({
    app_id: z.string().trim().regex(/^[0-9]{5,25}$/, 'debe tener solo dígitos (5 a 25)'),
    app_secret: z.string().trim().regex(/^[\x21-\x7E]{16,200}$/, 'el App Secret tiene un formato no válido'),
  })
  .strict();
export type MetaAppDto = z.infer<typeof metaAppSchema>;
