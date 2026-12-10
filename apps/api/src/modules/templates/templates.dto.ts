import { z } from 'zod';
import { TEMPLATE_LANGUAGES } from './template-languages';

/** La forma de una plantilla nueva (ADR-82, 82.4a). Las reglas de contenido, con su mensaje por campo, viven en `new-template.ts`; aquí solo se acota el tamaño. */
export const createTemplateSchema = z
  .object({
    name: z.string().max(600),
    language: z.enum(TEMPLATE_LANGUAGES),
    category: z.enum(['utility', 'marketing']),
    header: z.object({ text: z.string().max(200), example: z.string().max(300).optional() }).strict().nullish(),
    body: z.object({ text: z.string().max(2000), examples: z.array(z.string().max(300)).max(20).default([]) }).strict(),
    footer: z.string().max(200).nullish(),
    buttons: z
      .array(z.object({ type: z.enum(['quick_reply', 'url', 'phone', 'request_contact']), text: z.string().max(100), url: z.string().max(2100).optional(), phone: z.string().max(40).optional() }).strict())
      .max(10)
      .default([]),
  })
  .strict();
export type CreateTemplateDto = z.infer<typeof createTemplateSchema>;

/** Elegir el archivo por defecto de una plantilla con archivo en el encabezado: un archivo de la biblioteca (ADR-86). */
export const setTemplateMediaSchema = z.object({ asset_id: z.uuid() }).strict();
export type SetTemplateMediaDto = z.infer<typeof setTemplateMediaSchema>;
