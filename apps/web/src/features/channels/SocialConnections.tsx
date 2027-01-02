import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { friendlyError } from '../../lib/errors';
import type { SocialAccount, SocialOverview, SocialPlatform } from '../../lib/types';
import { Alert, Button } from '../../ui/controls';
import { Modal } from '../../ui/Modal';
import { CARD_BUTTON as SMALL, ConnectionCard, type ConnectionStatus } from './ConnectionCard';
import type { ConnectionLogoKey } from './ConnectionLogo';
import { useSocialActions, useSocialAccounts } from './useSocial';

export const SOCIAL_CARDS: ReadonlyArray<{ platform: SocialPlatform; name: string; description: string; words: string[] }> = [
  { platform: 'facebook', name: 'Messenger', description: 'Conversaciones de tu página de Facebook en el Inbox.', words: ['facebook', 'messenger', 'zernio'] },
  { platform: 'instagram', name: 'Instagram', description: 'Mensajes directos de tu cuenta de Instagram en el Inbox.', words: ['instagram', 'zernio'] },
  { platform: 'whatsapp', name: 'WhatsApp vía Zernio', description: 'WhatsApp oficial de Meta conectado a través de nuestro proveedor Zernio.', words: ['whatsapp', 'zernio'] },
];

const LOGO: Record<SocialPlatform, ConnectionLogoKey> = { facebook: 'messenger', instagram: 'instagram', whatsapp: 'zernio' };

/** Qué se puede hacer por estas cuentas y los plazos que pone Meta (ADR-82). */
export const SOCIAL_WINDOW_NOTE = 'Los mensajes llegan a la Bandeja y se responden desde aquí. Meta pone el plazo: 24 h desde el último mensaje del cliente; en Messenger e Instagram, hasta 7 días solo una persona, a mano. En WhatsApp, pasadas las 24 h solo sale una plantilla aprobada.';

const OUTCOMES: Record<string, { kind: 'ok' | 'info' | 'error'; text: string }> = {
  connected: { kind: 'ok', text: `Cuenta conectada. ${SOCIAL_WINDOW_NOTE}` },
  denied: { kind: 'info', text: 'No se conectó: se canceló la autorización.' },
  invalid: { kind: 'error', text: 'El enlace de autorización venció o no es válido. Vuelve a intentarlo.' },
  mismatch: { kind: 'error', text: 'No pudimos confirmar la cuenta autorizada. Pulsa «Actualizar cuentas» o vuelve a intentarlo.' },
  in_use: { kind: 'error', text: 'Esa cuenta ya está conectada en otra empresa, así que no se conectó aquí.' },
  limit: { kind: 'error', text: 'Tu empresa ya tiene el máximo de cuentas conectadas por esta vía.' },
  payment: { kind: 'error', text: 'La plataforma necesita actualizar su plan con el proveedor. Avisa a soporte.' },
  unavailable: { kind: 'error', text: 'Esta conexión aún no está disponible en la plataforma. Avisa a soporte.' },
  error: { kind: 'error', text: 'No se pudo completar la conexión. Inténtalo de nuevo en unos minutos.' },
};

/** El resultado con el que vuelve el navegador después de autorizar (`?social=…`). */
export function SocialOutcomeNotice() {
  const [params, setParams] = useSearchParams();
  const outcome = OUTCOMES[params.get('social') ?? ''];
  if (!outcome) return null;
  const dismiss = (): void => {
    const next = new URLSearchParams(params);
    next.delete('social');
    next.delete('platform');
    setParams(next, { replace: true });
  };
  return (
    <div className="grid gap-2">
      <Alert kind={outcome.kind}>{outcome.text}</Alert>
      <div><Button className={SMALL} onClick={dismiss}>Entendido</Button></div>
    </div>
  );
}

function statusOf(accounts: SocialAccount[], available: boolean): ConnectionStatus {
  if (accounts.some((a) => a.status === 'needs_reconnect')) return 'reconnect';
  if (accounts.length > 0) return 'connected';
  return available ? 'disconnected' : 'soon';
}

const accountName = (a: SocialAccount): string => a.display_name ?? (a.username ? `@${a.username}` : 'Cuenta sin nombre');

function AccountRow({ account: a, canReconnect, onReconnect, onError }: { account: SocialAccount; canReconnect: boolean; onReconnect: () => void; onError: (m: string | undefined) => void }) {
  const { disconnect } = useSocialActions();
  const [confirm, setConfirm] = useState(false);
  const name = accountName(a);
  return (
    <li className="grid gap-1.5 rounded-xl border border-line p-2.5">
      <div className="min-w-0">
        <span className="block truncate font-semibold">{name}</span>
        {a.username && a.display_name && a.username !== a.display_name ? <span className="block truncate text-muted">{a.username}</span> : null}
        {a.status === 'needs_reconnect' ? <span className="block text-crit">Hay que volver a autorizarla.</span> : null}
      </div>
      {confirm ? (
        <div className="flex flex-wrap items-center gap-2">
          <span>¿Desconectar «{name}»?</span>
          <Button variant="danger" className={SMALL} loading={disconnect.isPending} onClick={() => { onError(undefined); disconnect.mutate(a.id, { onError: (e) => { setConfirm(false); onError(friendlyError(e, 'No pudimos desconectar la cuenta.')); } }); }}>Sí, desconectar</Button>
          <Button className={SMALL} onClick={() => setConfirm(false)}>No</Button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {a.platform === 'whatsapp' && a.channel ? <Link to={`/settings/templates?channel=${a.channel.id}`} aria-label={`Plantillas de ${name}`} className="inline-flex items-center justify-center rounded-[11px] border border-line bg-surface px-3 py-1.5 text-[12.5px] font-semibold hover:bg-surface2 max-md:min-h-[44px]">Plantillas</Link> : null}
          {a.status === 'needs_reconnect' ? <Button variant="primary" className={SMALL} aria-label={`Reconectar ${name}`} disabled={!canReconnect} onClick={onReconnect}>Reconectar</Button> : null}
          <Button className={SMALL} aria-label={`Desconectar ${name}`} onClick={() => setConfirm(true)}>Desconectar</Button>
        </div>
      )}
    </li>
  );
}

/** Las tarjetas de Messenger, Instagram y WhatsApp vía Zernio (ADR-82). Sin la clave de la plataforma, Messenger e Instagram salen como «Próximamente» y la de WhatsApp no se muestra. */
export function SocialCards({ match, onError, queueName }: { match: (...words: string[]) => boolean; onError: (m: string | undefined) => void; queueName: (id: string | null) => string | null }) {
  const q = useSocialAccounts();
  const data: SocialOverview | undefined = q.data;
  const [dialog, setDialog] = useState<{ platform: SocialPlatform; accountId?: string } | null>(null);
  const available = data?.available === true;
  const full = !!data && data.used >= data.limit;
  return (
    <>
      {SOCIAL_CARDS.filter((c) => match(c.name, ...c.words)).map((c) => {
        const accounts = data?.accounts.filter((a) => a.platform === c.platform) ?? [];
        const status = statusOf(accounts, available);
        if (c.platform === 'whatsapp' && status === 'soon') return null;
        const queues = [...new Set(accounts.flatMap((a) => (a.channel ? [queueName(a.channel.queue_id) ?? 'sin departamento'] : [])))];
        return (
          <ConnectionCard
            key={c.platform}
            name={c.name}
            description={c.description}
            status={status}
            logo={LOGO[c.platform]}
            category="Zernio"
            details={queues.length > 0 ? [`Departamento: ${queues.join(', ')}`] : []}
            note={
              accounts.length > 0 || (available && full) ? (
                <div className="grid gap-2">
                  {accounts.length > 0 ? (
                    <ul aria-label={`Cuentas de ${c.name}`} className="grid gap-2">
                      {accounts.map((a) => <AccountRow key={a.id} account={a} canReconnect={available} onReconnect={() => setDialog({ platform: c.platform, accountId: a.id })} onError={onError} />)}
                    </ul>
                  ) : null}
                  {accounts.length > 0 ? <span className="text-muted">{SOCIAL_WINDOW_NOTE}</span> : null}
                  {available && full ? <span className="text-muted">Llegaste al máximo de {data!.limit} cuentas conectadas por esta vía.</span> : null}
                </div>
              ) : undefined
            }
          >
            {available ? <Button variant="primary" className={SMALL} aria-label={`Conectar ${c.name}`} disabled={full} onClick={() => setDialog({ platform: c.platform })}>{accounts.length > 0 ? 'Conectar otra' : 'Conectar'}</Button> : undefined}
            {available ? <RefreshButton name={c.name} onError={onError} /> : undefined}
          </ConnectionCard>
        );
      })}
      {dialog ? <SocialConnectDialog platform={dialog.platform} accountId={dialog.accountId} onClose={() => setDialog(null)} /> : null}
    </>
  );
}

function RefreshButton({ name, onError }: { name: string; onError: (m: string | undefined) => void }) {
  const { refresh } = useSocialActions();
  return (
    <Button className={SMALL} aria-label={`Actualizar cuentas de ${name}`} loading={refresh.isPending} onClick={() => { onError(undefined); refresh.mutate(undefined, { onError: (e) => onError(friendlyError(e, 'No pudimos actualizar las cuentas.')) }); }}>
      Actualizar cuentas
    </Button>
  );
}

const NEEDS: Record<SocialPlatform, string> = {
  facebook: 'Necesitas administrar la página de Facebook. Solo pedimos permiso para sus mensajes.',
  instagram: 'Necesitas una cuenta profesional de Instagram (empresa o creador). Solo pedimos permiso para sus mensajes.',
  whatsapp: 'Necesitas el número y acceso a la cuenta de Meta de tu empresa. Meta cobra los mensajes a tu cuenta de WhatsApp: agrega allí un método de pago o dejará de entregarlos.',
};

/** Antes de salir a autorizar: qué se va a ver, quién procesa los mensajes y, en WhatsApp, cómo queda el número. */
function SocialConnectDialog({ platform, accountId, onClose }: { platform: SocialPlatform; accountId: string | undefined; onClose: () => void }) {
  const { connect } = useSocialActions();
  const [onboarding, setOnboarding] = useState<'coexistence' | 'api'>('coexistence');
  const [error, setError] = useState<string>();
  const name = SOCIAL_CARDS.find((c) => c.platform === platform)!.name;
  const go = (): void => {
    setError(undefined);
    connect.mutate(
      { platform, ...(platform === 'whatsapp' && !accountId ? { whatsapp_onboarding: onboarding } : {}), ...(accountId ? { account_id: accountId } : {}) },
      { onSuccess: (r) => window.location.assign(r.url), onError: (e) => setError(friendlyError(e, 'No pudimos empezar la conexión.')) },
    );
  };
  return (
    <Modal title={`${accountId ? 'Reconectar' : 'Conectar'} ${name}`} onClose={onClose} wide>
      <p className="text-[13px]">{NEEDS[platform]}</p>
      <p className="text-[13px] text-muted">
        Te llevamos a la pantalla de autorización. Allí verás el nombre <b>Zernio</b>: es el proveedor que usamos mientras Meta aprueba nuestra conexión directa. Zernio procesa y guarda los mensajes de las cuentas que conectes; infórmalo a tus clientes en tu aviso de privacidad.
      </p>
      {platform === 'whatsapp' && !accountId ? (
        <fieldset className="grid gap-2">
          <legend className="mb-1 text-[13px] font-bold">¿Cómo quieres usar el número?</legend>
          {([['coexistence', 'Seguir usándolo también en la app WhatsApp Business del teléfono (recomendado)', 'Para dejar de compartirlo hay que hacerlo desde el teléfono.'], ['api', 'Usarlo solo desde la plataforma', 'El número deja de funcionar en la app del teléfono.']] as const).map(([value, label, hint]) => (
            <label key={value} className="flex min-h-[44px] items-start gap-2 rounded-xl border border-line p-2.5 text-[13px]">
              <input type="radio" name="whatsapp-onboarding" className="mt-1" checked={onboarding === value} onChange={() => setOnboarding(value)} />
              <span className="grid"><span className="font-semibold">{label}</span><span className="text-muted">{hint}</span></span>
            </label>
          ))}
        </fieldset>
      ) : null}
      <p className="text-[12.5px] text-muted">{SOCIAL_WINDOW_NOTE}</p>
      {error ? <Alert>{error}</Alert> : null}
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>Cancelar</Button>
        <Button variant="primary" loading={connect.isPending} onClick={go}>Continuar a la autorización</Button>
      </div>
    </Modal>
  );
}
