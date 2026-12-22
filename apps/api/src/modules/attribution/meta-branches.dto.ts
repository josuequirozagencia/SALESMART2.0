import { z } from 'zod';

const metaId = (message: string) => z.string().trim().regex(/^[0-9]{5,30}$/, message);
const datasetId = metaId('el identificador del dataset son solo dígitos');
const accessToken = z.string().trim().min(20).max(1024).regex(/^\S+$/, 'el token no lleva espacios');
const testEventCode = z.string().trim().regex(/^[A-Za-z0-9_-]{1,40}$/, 'letras, números, guion y guion bajo (máximo 40)').nullable();
const name = z.string().trim().min(1).max(60);

export const createBranchSchema = z.object({ name, dataset_id: datasetId, access_token: accessToken, test_event_code: testEventCode.optional() }).strict();
export type CreateBranchDto = z.infer<typeof createBranchSchema>;

export const updateBranchSchema = z
  .object({ name: name.optional(), dataset_id: datasetId.optional(), access_token: accessToken.optional(), test_event_code: testEventCode.optional(), status: z.enum(['active', 'inactive']).optional() })
  .strict();
export type UpdateBranchDto = z.infer<typeof updateBranchSchema>;

export const assignDepartmentSchema = z.object({ branch_id: z.uuid().nullable() }).strict();
export type AssignDepartmentDto = z.infer<typeof assignDepartmentSchema>;

export const connectionMessagingSchema = z
  .object({
    /** Con el token de qué sucursal se manda; null = la sucursal por omisión. */
    branch_id: z.uuid().nullable(),
    /** Cuenta de WhatsApp Business del número. Solo en conexiones que no la traen (QR, Zernio): la oficial la toma de sus datos. */
    waba_id: metaId('el identificador de la cuenta de WhatsApp Business son solo dígitos').optional(),
    /** Solo si ya se tiene: si falta, se le pide a Meta el dataset vinculado a la cuenta. */
    messaging_dataset_id: datasetId.optional(),
  })
  .strict();
export type ConnectionMessagingDto = z.infer<typeof connectionMessagingSchema>;
