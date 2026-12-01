import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiError } from '../../lib/api';
import { friendlyError } from '../../lib/errors';
import { playIncomingSound, soundEnabled, soundVolume } from '../../lib/notifySound';
import { currentSubscription, disablePush, enablePush, fetchPushConfig, fetchPushStatus, notificationPermission, pushSupport, sendPushTest, updateShowText, type PushTestResult } from '../../lib/push';
import { useSession } from '../../lib/session';
import { Alert, Button } from '../../ui/controls';

/** A quién llegan los avisos del navegador (la regla del servidor; V27). */
export const WHO_GETS_THEM =
  'Recibes avisos de las conversaciones que atiendes o en las que colaboras. Las que no tienen responsable avisan a los administradores. Mientras tienes una conversación abierta y a la vista no se te avisa de ella. La campana muestra además menciones, tareas, ventas y alertas.';

/** Cómo quitar el bloqueo del permiso según el navegador. */
export function unblockHelp(userAgent: string): string {
  if (/iPhone|iPad|iPod/.test(userAgent)) return 'Abre Ajustes del iPhone › Notificaciones, elige esta aplicación y actívalas; luego vuelve aquí.';
  if (/Firefox\//.test(userAgent)) return 'Pulsa el candado de la barra de direcciones, borra el bloqueo de «Enviar notificaciones», recarga la página y vuelve aquí.';
  if (/Edg\//.test(userAgent)) return 'Pulsa el candado de la barra de direcciones › Permisos para este sitio › Notificaciones › Permitir, y recarga la página.';
  if (/Chrome\//.test(userAgent)) return 'Pulsa el icono junto a la dirección › Notificaciones › Permitir, y recarga la página.';
  if (/Safari\//.test(userAgent)) return 'En Safari › Ajustes › Sitios web › Notificaciones, permite este sitio y recarga la página.';
  return 'Permite las notificaciones de este sitio desde el candado de la barra de direcciones y vuelve aquí.';
}

const browsers = (n: number): string => (n === 1 ? '1 navegador' : `${n} navegadores`);

/** Qué pasó con la prueba, en palabras. */
export function testOutcome(r: PushTestResult): string {
  if (r.sent > 0) return `Aviso enviado a ${browsers(r.sent)}. Debería aparecer como notificación del sistema; si no la ves, revisa que tu sistema permita las notificaciones de ese navegador.${r.gone + r.failed > 0 ? ` ${r.gone + r.failed === 1 ? 'Otro navegador no lo recibió' : `Otros ${r.gone + r.failed} navegadores no lo recibieron`}.` : ''}`;
  if (r.gone > 0) return `${r.gone === 1 ? '1 navegador ya no estaba suscrito' : `${r.gone} navegadores ya no estaban suscritos`}: vuelve a activar los avisos en cada uno.`;
  if (r.failed > 0) return 'El servicio de notificaciones no aceptó el aviso. Inténtalo de nuevo en unos minutos.';
  return 'No tienes ningún navegador activado.';
}

/** Avisos del navegador (push): UN estado claro de este navegador, activar o desactivar y probar. */
export function PushCard() {
  const qc = useQueryClient();
  const { state } = useSession();
  const me = state.status === 'authed' ? state.me : null;
  const support = pushSupport();
  const cfg = useQuery({ queryKey: ['push-config'], retry: false, staleTime: 60_000, queryFn: fetchPushConfig });
  const mine = useQuery({
    queryKey: ['push-status'],
    enabled: support === 'ok' && cfg.data?.enabled === true,
    retry: false,
    queryFn: async () => {
      const sub = await currentSubscription();
      return sub ? fetchPushStatus(sub.endpoint) : { subscribed: false, show_text: false };
    },
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [testNote, setTestNote] = useState<string>();
  const run = async (fn: () => Promise<unknown>, fallback: string): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: ['push-status'] });
    } catch (e) {
      setError(e instanceof Error && !('status' in e) ? e.message : friendlyError(e, fallback));
    } finally {
      setBusy(false);
    }
  };
  const subscribed = mine.data?.subscribed === true;
  const permission = notificationPermission();
  const enabled = cfg.data?.enabled === true;

  const status = !cfg.data ? null
    : !enabled ? 'Los avisos no están disponibles en el servidor.'
      : support === 'insecure' ? 'Los avisos solo funcionan en una conexión segura (HTTPS).'
        : support === 'unsupported' ? 'Este navegador no admite avisos.'
          : subscribed ? 'Activas en este navegador.'
            : permission === 'denied' ? 'El permiso está bloqueado.'
              : 'No activadas en este navegador.';
  const help = !cfg.data ? null
    : !enabled ? 'El sonido y la campana «Avisos» te mantienen al tanto.'
      : support === 'unsupported' ? 'En iPhone y iPad, instala primero la app en la pantalla de inicio (Compartir › Añadir a pantalla de inicio) y ábrela desde ahí.'
        : support === 'ok' && !subscribed && permission === 'denied' ? unblockHelp(navigator.userAgent)
          : null;

  const test = (): void => {
    setTestNote(undefined);
    // El sonido se toca dentro del clic, con el volumen de la persona
    if (me && soundEnabled(me.user.id, me.organization.id)) playIncomingSound(soundVolume(me.user.id, me.organization.id));
    void run(async () => {
      try {
        setTestNote(testOutcome(await sendPushTest()));
      } catch (e) {
        if (e instanceof ApiError && e.status === 429) setTestNote('Espera unos segundos antes de volver a probar.');
        else throw e;
      }
    }, 'No pudimos enviar la notificación de prueba.');
  };

  return (
    <section aria-label="Notificaciones del navegador" className="grid gap-3 rounded-2xl border border-line bg-surface p-4">
      <div>
        <h2 className="text-[15px] font-bold">Notificaciones del navegador</h2>
        <p className="text-[12.5px] text-muted">Te avisan de un mensaje nuevo aunque tengas la pestaña cerrada o en segundo plano. Se activan por navegador y solo cuando tú lo pides.</p>
        <p className="mt-1 text-[12.5px] text-muted">{WHO_GETS_THEM}</p>
      </div>
      {cfg.isPending ? <p className="text-[12.5px] text-muted">Revisando…</p> : null}
      {cfg.isError ? <Alert>{friendlyError(cfg.error, 'No pudimos revisar si las notificaciones están disponibles.')}</Alert> : null}
      {status ? (
        <div role="status" aria-label="Estado de los avisos" className="grid gap-1">
          <p className="text-[13px] font-semibold">{status}</p>
          {help ? <p className="text-[12.5px] text-muted">{help}</p> : null}
        </div>
      ) : null}
      {enabled && subscribed ? (
        <label className="flex min-h-11 items-start gap-3 text-[13px]">
          <input type="checkbox" role="switch" checked={mine.data?.show_text === true} disabled={busy} onChange={(e) => void run(() => updateShowText(e.target.checked), 'No pudimos guardar el cambio.')} className="mt-0.5 size-5 accent-[var(--accent)]" />
          <span><b className="font-semibold">Mostrar el texto del mensaje</b><span className="block text-[12px] text-muted">Si lo apagas, la notificación dice solo «Mensaje nuevo» (más privado en una pantalla bloqueada o compartida).</span></span>
        </label>
      ) : null}
      {enabled ? (
        <div className="flex flex-wrap items-center gap-3">
          {support === 'ok' && !subscribed ? <Button variant="primary" loading={busy} disabled={permission === 'denied' || !me} onClick={() => void run(() => enablePush(cfg.data?.public_key ?? '', false, me!.user.id), 'No pudimos activar las notificaciones.')}>Activar notificaciones</Button> : null}
          <Button loading={busy} onClick={test}>Enviar notificación de prueba</Button>
          {support === 'ok' && subscribed ? <Button loading={busy} onClick={() => void run(disablePush, 'No pudimos desactivar las notificaciones.')}>Desactivar en este navegador</Button> : null}
        </div>
      ) : null}
      {testNote ? <p role="status" className="text-[12.5px] text-muted">{testNote}</p> : null}
      {error ? <Alert>{error}</Alert> : null}
    </section>
  );
}
