import { and, eq } from 'drizzle-orm';
import { channelAccounts, messages, type TenantTx } from '../../db';

/** El nombre de la conexión, recortado: la explicación entera debe caber en `messages.error` (300 caracteres). */
const short = (name: string): string => (name.length > 60 ? `${name.slice(0, 59)}…` : name);

const OFFICIAL: Readonly<Record<string, (name: string) => string>> = {
  invalid_token: (n) => `Este chat sale por la conexión oficial de WhatsApp «${n}», no por QR, y Meta rechazó su token: el administrador debe actualizarlo en Configuración › Conexiones`,
  number_not_found: (n) => `El número de la conexión oficial de WhatsApp «${n}» ya no existe en Meta: el administrador debe revisarla en Configuración › Conexiones`,
  channel_off: (n) => `La conexión oficial de WhatsApp «${n}» está desactivada o desconectada. Actívala y vuelve a intentar`,
  credentials: (n) => `No se pueden leer las credenciales de la conexión oficial de WhatsApp «${n}»: el administrador debe volver a pegar el token`,
};
const QR: Readonly<Record<string, (name: string) => string>> = {
  channel_off: (n) => `La conexión de WhatsApp por QR «${n}» está desactivada o borrada. Actívala y vuelve a intentar`,
  qr_session_down: (n) => `La sesión de WhatsApp por QR «${n}» estuvo caída más de 24 horas: vuelve a escanear el QR y envía el mensaje otra vez`,
  not_found: (n) => `La sesión de WhatsApp por QR «${n}» ya no existe: vuelve a crear la conexión`,
};

/** El texto de un fallo que es culpa de la CONEXIÓN, con su nombre y su tipo; null si ese fallo no depende de ella. */
export function connectionFailureText(provider: string, name: string, code: string): string | null {
  const texts = provider === 'meta_cloud' ? OFFICIAL : provider === 'evolution' || provider === 'waha' ? QR : {};
  return texts[code]?.(short(name)) ?? null;
}

/**
 * Lo que se le muestra a la persona cuando un mensaje no salió: si la culpa es de la conexión, dice CUÁL (una empresa puede tener la oficial y la de QR a la vez, y cada chat responde por la
 * conexión por la que entró). En lo demás, el texto de siempre.
 */
export async function messageErrorText(tx: TenantTx, messageId: string, code: string, fallback: string): Promise<string> {
  if (!OFFICIAL[code] && !QR[code]) return fallback;
  const [c] = await tx
    .select({ provider: channelAccounts.provider, name: channelAccounts.name })
    .from(messages)
    .innerJoin(channelAccounts, and(eq(channelAccounts.organizationId, messages.organizationId), eq(channelAccounts.id, messages.channelAccountId)))
    .where(eq(messages.id, messageId))
    .limit(1);
  return (c && connectionFailureText(c.provider, c.name, code)) ?? fallback;
}
