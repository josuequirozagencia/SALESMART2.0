import { useState } from 'react';
import { useCelebratePref } from '../../lib/celebrate';
import { playIncomingSound, unlockSound, useSoundPref, useSoundReady, useSoundVolume } from '../../lib/notifySound';
import { Alert, Button } from '../../ui/controls';
import { SettingsNav } from '../app/SettingsNav';
import { MetaAlertCard } from './MetaAlertCard';
import { PushCard } from './PushCard';

/** El sonido de aviso: activado, volumen y si el navegador ya deja sonar. */
function SoundCard() {
  const sound = useSoundPref();
  const { volume, set } = useSoundVolume();
  const ready = useSoundReady();
  const [note, setNote] = useState<string>();
  return (
    <section aria-label="Sonido" className="grid gap-3 rounded-2xl border border-line bg-surface p-4">
      <div>
        <h2 className="text-[15px] font-bold">Sonido de los avisos</h2>
        <p className="text-[12.5px] text-muted">Suena cuando llega un mensaje de un cliente o un aviso de la campana. No suena por tus propias acciones ni por la conversación que ya tienes abierta a la vista. Se recuerda en este navegador.</p>
      </div>
      <label className="flex min-h-11 items-center gap-3 text-[13.5px] font-semibold">
        <input type="checkbox" role="switch" checked={sound.enabled} onChange={(e) => sound.set(e.target.checked)} className="size-5 accent-[var(--accent)]" />
        Sonido de mensaje nuevo
      </label>
      <label className="flex min-h-11 flex-wrap items-center gap-3 text-[13px] font-semibold">
        Volumen
        <input type="range" min={0} max={100} step={5} value={volume} disabled={!sound.enabled} onChange={(e) => set(Number(e.target.value))} aria-valuetext={`${volume} %`} className="w-48 accent-[var(--accent)] disabled:opacity-60" />
        <span aria-hidden="true">{volume} %</span>
      </label>
      {/* Los dos estados comparten el MISMO hueco: el primer toque en cualquier sitio desbloquea el sonido y, si el aviso desapareciera, la pantalla saltaría y ese clic se perdería */}
      <div className="grid">
        <div className={`col-start-1 row-start-1 ${ready ? 'invisible' : ''}`} aria-hidden={ready || undefined}>
          <Alert kind="info">
            <span className="grid justify-items-start gap-2">
              El sonido está bloqueado hasta que toques la pantalla.
              <Button onClick={unlockSound}>Activar sonido</Button>
            </span>
          </Alert>
        </div>
        {ready ? <p className="col-start-1 row-start-1 self-center text-[12.5px] text-muted">El sonido está listo en este navegador.</p> : null}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={() => setNote(playIncomingSound(volume) ? undefined : 'No se pudo reproducir el sonido: toca la página una vez e inténtalo de nuevo.')}>Probar el sonido</Button>
        {note ? <span role="status" className="text-[12.5px] text-muted">{note}</span> : null}
      </div>
      <p className="text-[12px] text-muted">En un teléfono o con el navegador en segundo plano, algunos sistemas silencian las páginas: el sonido propio suena con la aplicación abierta. Con la aplicación cerrada, la notificación usa el sonido del sistema.</p>
    </section>
  );
}

/**
 * Configuración › Notificaciones (v6 fase E; V27). El sonido y su volumen son preferencias de este navegador, por persona y empresa. Los avisos del navegador (con la pestaña cerrada) se activan aquí,
 * por navegador: solo entonces se pide el permiso. La suscripción vive en el servidor (por persona y empresa) y se da de baja al cerrar sesión.
 */
export function NotificationsSettingsPage() {
  const celebrate = useCelebratePref();
  return (
    <div className="grid gap-4">
      <SettingsNav />
      <SoundCard />
      <section aria-label="Celebrar las ventas" className="grid gap-3 rounded-2xl border border-line bg-surface p-4">
        <div>
          <h2 className="text-[15px] font-bold">Celebrar las ventas</h2>
          <p className="text-[12.5px] text-muted">Al registrar TÚ una venta suena una caja registradora y cae confeti. No se celebra lo que registran otras personas ni las ventas automáticas. Con «reducir movimiento» activado en tu sistema no hay confeti, y el sonido sigue solo si tienes activado el sonido de arriba. Se recuerda en este navegador.</p>
        </div>
        <label className="flex min-h-11 items-center gap-3 text-[13.5px] font-semibold">
          <input type="checkbox" role="switch" checked={celebrate.enabled} onChange={(e) => celebrate.set(e.target.checked)} className="size-5 accent-[var(--accent)]" />
          Celebrar las ventas
        </label>
      </section>
      <PushCard />
      <MetaAlertCard />
    </div>
  );
}
