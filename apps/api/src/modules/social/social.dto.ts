import { z } from 'zod';
import { SOCIAL_PLATFORMS } from './social.ports';

export const connectSocialSchema = z
  .object({
    platform: z.enum(SOCIAL_PLATFORMS),
    /** Solo WhatsApp: seguir usando el número en la app del teléfono (`coexistence`, por omisión) o dejarlo solo en la API. */
    whatsapp_onboarding: z.enum(['coexistence', 'api']).optional(),
    /** Para volver a autorizar una cuenta ya conectada. */
    account_id: z.string().uuid().optional(),
  })
  .strict()
  .refine((v) => v.whatsapp_onboarding === undefined || v.platform === 'whatsapp', { path: ['whatsapp_onboarding'], message: 'Solo aplica a WhatsApp' });
export type ConnectSocialDto = z.infer<typeof connectSocialSchema>;

/** Lo que vuelve en la dirección del navegador. No está firmado por el proveedor: solo se usa nuestro `ss_state` y lo demás se comprueba contra el proveedor. Lo que no se usa se descarta. */
export const socialCallbackSchema = z.object({
  ss_state: z.string().max(1000).optional(),
  profileId: z.string().max(64).optional(),
  accountId: z.string().max(64).optional(),
  error: z.string().max(120).optional(),
});
export type SocialCallbackDto = z.infer<typeof socialCallbackSchema>;
