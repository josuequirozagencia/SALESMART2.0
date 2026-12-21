import { Injectable } from '@nestjs/common';
import type { TypingEvent, TypingListener } from './realtime.types';

/**
 * Aviso de que una persona escribe (o dejó de escribir) en una conversación, mandado por su propio socket (v34, indicador de escribiendo). Solo en memoria: nunca se guarda ni pasa por una
 * transacción. Quien sepa mandarlo al canal real del contacto (hoy solo `qr`, para WhatsApp por QR) se suscribe una vez al arrancar; un oyente que falla no afecta a los demás ni al tiempo real.
 */
@Injectable()
export class TypingBus {
  private readonly listeners: TypingListener[] = [];

  subscribe(listener: TypingListener): () => void {
    if (!this.listeners.includes(listener)) this.listeners.push(listener);
    return () => {
      const i = this.listeners.indexOf(listener);
      if (i >= 0) this.listeners.splice(i, 1);
    };
  }

  publish(event: TypingEvent): void {
    for (const l of this.listeners) {
      try {
        l(event);
      } catch {
        // un oyente nunca debe tumbar el tiempo real ni a los demás oyentes
      }
    }
  }
}
