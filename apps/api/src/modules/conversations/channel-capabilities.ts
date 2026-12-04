/**
 * ADR-82 (82.2): las conexiones del puente de Zernio (Messenger, Instagram y WhatsApp) por ahora SOLO RECIBEN. Escribirles desde Sales Smart llega con la rebanada 82.3.
 * Hasta entonces nada intenta enviar por ellas: ni una persona, ni un mensaje automático, ni una regla, ni un recordatorio, ni el agente de IA (no se les puede asignar uno).
 */
export const isReceiveOnly = (provider: string): boolean => provider === 'zernio';

export const RECEIVE_ONLY_CODE = 'CHANNEL_SEND_PENDING';

export const RECEIVE_ONLY_TEXT = 'Por ahora los mensajes de esta conexión solo llegan a Sales Smart: responde desde la aplicación de Meta mientras activamos el envío desde aquí';
