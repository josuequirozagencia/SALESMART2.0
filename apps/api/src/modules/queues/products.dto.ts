import { z } from 'zod';

/** Tope de productos por cola (M6.1): un catálogo más grande se vuelve inmanejable en un selector del chat. */
export const MAX_PRODUCTS_PER_QUEUE = 200;

const name = z.string().trim().min(1).max(120).refine((v) => !/\p{Cc}/u.test(v), 'caracteres no permitidos');
const kind = z.enum(['product', 'service']);
/** Precio en la moneda de la empresa: número o texto con hasta 2 decimales; se guarda exacto (`numeric(14,2)`), nunca como flotante. */
const price = z
  .union([z.number(), z.string().trim()])
  .transform((v) => (typeof v === 'number' ? String(v) : v))
  .refine((v) => /^\d{1,9}(\.\d{1,2})?$/.test(v), 'precio con hasta 2 decimales (máximo 999999999.99)')
  .transform((v) => Number(v).toFixed(2));

/** Descripción corta (V26): admite saltos de línea, sin otros caracteres de control; vacía = sin descripción. */
const description = z
  .string()
  .transform((s) => s.replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n]/gu, '').trim())
  .pipe(z.string().max(500))
  .transform((s) => (s === '' ? null : s))
  .nullable();

export const createProductSchema = z.object({ name, kind: kind.optional(), price, active: z.boolean().optional(), negotiable: z.boolean().optional(), description: description.optional() }).strict();
export type CreateProductDto = z.infer<typeof createProductSchema>;

export const updateProductSchema = z
  .object({ name: name.optional(), kind: kind.optional(), price: price.optional(), active: z.boolean().optional(), negotiable: z.boolean().optional(), description: description.optional() })
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: 'no hay nada que cambiar' });
export type UpdateProductDto = z.infer<typeof updateProductSchema>;

/** Fotos que admite un producto (V26, ADR-78). Pedir más responde 409 `PRODUCT_PHOTO_LIMIT`. */
export const MAX_PHOTOS_PER_PRODUCT = 5;

/** El conjunto COMPLETO y ordenado de fotos del producto (ids de archivos de la biblioteca); `[]` las quita todas. */
export const setProductPhotosSchema = z
  .object({ asset_ids: z.array(z.uuid()).max(50) })
  .strict()
  .refine((b) => new Set(b.asset_ids).size === b.asset_ids.length, { message: 'una foto no puede ir dos veces', path: ['asset_ids'] });
export type SetProductPhotosDto = z.infer<typeof setProductPhotosSchema>;
