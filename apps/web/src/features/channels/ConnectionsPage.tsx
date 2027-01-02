import { useId, useState, type ReactNode } from 'react';
import { friendlyError } from '../../lib/errors';
import { shortDateTime } from '../../lib/format';
import type { Channel } from '../../lib/types';
import { Alert, Button, Input, Spinner } from '../../ui/controls';
import { Link } from 'react-router-dom';
import { SendLimitsCard } from './SendLimitsCard';
import { SettingsNav } from '../app/SettingsNav';
import { useCalendarConnection } from '../calendar/useCalendar';
import { useGhlConnection } from '../ghl/useGhl';
import { NumberMessaging } from '../meta/NumberMessaging';
import { useMetaSettings } from '../meta/useMeta';
import { useQueues } from '../queues/useQueues';
import { ChannelDialog } from './ChannelDialog';
import { CARD_BUTTON as SMALL, CARD_LINK, CARD_LINK_PRIMARY, ConnectionCard, type ConnectionStatus } from './ConnectionCard';
import { ConnectionHealth } from './ConnectionHealth';
import { MetaAppDialog } from './MetaAppDialog';
import { PhoneRequestDialog } from './PhoneRequestDialog';
import { QrSection } from './QrSection';
import { SOCIAL_CARDS, SocialCards, SocialOutcomeNotice } from './SocialConnections';
import { TemplatesDialog } from './TemplatesDialog';
import { useQrChannels } from './useQrChannels';
import { useCheckChannel, useChannels, useDisconnectChannel, useUpdateChannel } from './useChannels';
import { useMetaApp } from './useMetaApp';
import { useSocialAccounts } from './useSocial';

function channelStatus(c: Channel): ConnectionStatus {
  if (c.status === 'disabled') return 'disabled';
  return c.last_error ? 'attention' : 'connected';
}

const fact = (term: string, value: ReactNode): ReactNode => (
  <dl className="flex gap-1.5"><dt className="text-muted">{term}</dt><dd className="min-w-0 break-all">{value}</dd></dl>
);

function ChannelCard({ channel: c, queueName, onEdit, onTemplates, onError }: { channel: Channel; queueName: string | null; onEdit: () => void; onTemplates: () => void; onError: (m: string | undefined) => void }) {
  const check = useCheckChannel();
  const update = useUpdateChannel();
  const disconnect = useDisconnectChannel();
  const [confirm, setConfirm] = useState(false);
  const [open, setOpen] = useState(false);
  const panel = useId();
  const fail = (fallback: string) => (e: unknown) => { setConfirm(false); onError(friendlyError(e, fallback)); };

  return (
    <ConnectionCard
      name={c.name}
      logo="whatsapp"
      status={channelStatus(c)}
      category="Oficial"
      description={`WhatsApp oficial · ${c.display_phone ?? 'Número sin confirmar'}${c.verified_name ? ` · ${c.verified_name}` : ''}`}
      details={[fact('Departamento', queueName ?? 'sin departamento'), fact('Último aviso de Meta', c.last_event_at ? shortDateTime(c.last_event_at) : 'ninguno todavía')]}
      note={
        <div className="grid gap-2">
          {c.last_error ? <Alert>{c.last_error}</Alert> : null}
          {open ? (
            <div id={panel} className="grid gap-2 rounded-xl border border-line p-2.5">
              {fact('WABA ID', <span className="font-mono">{c.waba_id}</span>)}
              {fact('Phone number ID', <span className="font-mono">{c.phone_number_id}</span>)}
              {fact('Token', <span className="font-mono">{c.token_last4 ? `••••${c.token_last4}` : 'sin token'}</span>)}
              {fact('Última comprobación', c.last_check_at ? shortDateTime(c.last_check_at) : 'nunca')}
              {confirm ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span>¿Desconectar «{c.name}»? Se borra el token guardado y el número queda libre.</span>
                  <Button variant="danger" className={SMALL} loading={disconnect.isPending} onClick={() => { onError(undefined); disconnect.mutate(c.id, { onError: fail('No pudimos desconectar el número.') }); }}>Sí, desconectar</Button>
                  <Button className={SMALL} onClick={() => setConfirm(false)}>No</Button>
                </div>
              ) : (
                <div className="flex flex-wrap gap-2">
                  <Button className={SMALL} aria-label={`Comprobar ${c.name}`} loading={check.isPending} onClick={() => { onError(undefined); check.mutate(c.id, { onError: fail('No pudimos comprobar la conexión.') }); }}>Comprobar</Button>
                  <Button className={SMALL} aria-label={`Editar ${c.name}`} onClick={onEdit}>Editar</Button>
                  <Button className={SMALL} aria-label={`Plantillas de ${c.name}`} onClick={onTemplates}>Plantillas</Button>
                  <Button className={SMALL} aria-label={`${c.status === 'active' ? 'Desactivar' : 'Activar'} ${c.name}`} loading={update.isPending} onClick={() => { onError(undefined); update.mutate({ id: c.id, input: { status: c.status === 'active' ? 'disabled' : 'active' } }, { onError: fail('No pudimos cambiar el estado.') }); }}>{c.status === 'active' ? 'Desactivar' : 'Activar'}</Button>
                  <Button className={SMALL} aria-label={`Desconectar ${c.name}`} onClick={() => setConfirm(true)}>Desconectar</Button>
                </div>
              )}
            </div>
          ) : null}
        </div>
      }
    >
      <Button className={SMALL} aria-label={`Gestionar ${c.name}`} aria-expanded={open} aria-controls={open ? panel : undefined} onClick={() => { setOpen(!open); setConfirm(false); }}>Gestionar</Button>
    </ConnectionCard>
  );
}

/** El aviso del canal NO OFICIAL que va SIEMPRE en su tarjeta (no se puede quitar ni acortar). */
export const QR_CARD_WARNING = 'No es la API oficial de WhatsApp. WhatsApp puede bloquear o suspender el número, la sesión puede desconectarse y no hay plantillas aprobadas. No lo uses con tu número principal.';

/** El enlace principal de una integración: «Reconectar» si su acceso venció, «Gestionar» si ya está puesta y «Configurar» si no. */
function IntegrationLink({ to, name, status }: { to: string; name: string; status: ConnectionStatus }) {
  const text = status === 'reconnect' ? 'Reconectar' : status === 'disconnected' ? 'Configurar' : 'Gestionar';
  return <Link to={to} aria-label={`${text} ${name}`} className={status === 'reconnect' || status === 'disconnected' ? CARD_LINK_PRIMARY : CARD_LINK}>{text}</Link>;
}

const masked = (v: string): string => `••••${v.slice(-4)}`;

/**
 * Configuración › Conexiones (M5.1 → M5.9, ADR-50). Galería de tarjetas en dos grupos: CANALES (por dónde hablan tus clientes: cada número de WhatsApp oficial es una tarjeta,
 * WhatsApp por QR —no oficial, con su aviso siempre a la vista—, y Messenger, Instagram y WhatsApp vía Zernio, ADR-82) e INTEGRACIONES (GoHighLevel, API de Conversiones de Meta y
 * Calendario de Google «Próximamente»). Cada tarjeta dice si está Conectada, Requiere atención, No conectada o Próximamente; el buscador filtra por nombre. El administrador conecta
 * cada número con los datos de Meta; el servidor comprueba el token antes de guardarlo, lo cifra y no lo devuelve jamás (solo los últimos 4 caracteres).
 */
export function ConnectionsPage() {
  const q = useChannels();
  const queues = useQueues();
  const qr = useQrChannels();
  const ghl = useGhlConnection();
  const meta = useMetaSettings();
  const calendar = useCalendarConnection();
  const metaApp = useMetaApp();
  const social = useSocialAccounts();
  const [refreshing, setRefreshing] = useState(false);
  const [appOpen, setAppOpen] = useState(false);
  const [phoneOpen, setPhoneOpen] = useState(false);
  const ownApp = metaApp.data?.app ?? null;
  const queueName = (id: string | null): string | null => (id ? (queues.data?.items.find((x) => x.id === id)?.name ?? null) : null);
  const [dialog, setDialog] = useState<{ channel?: Channel } | null>(null);
  const [templatesOf, setTemplatesOf] = useState<Channel | null>(null);
  const [error, setError] = useState<string>();
  const [search, setSearch] = useState('');
  const items = q.data?.items ?? [];
  const vaultOk = q.data?.vault.available !== false;
  const term = search.trim().toLowerCase();
  const match = (...words: Array<string | null | undefined>): boolean => term === '' || words.some((w) => (w ?? '').toLowerCase().includes(term));

  const qrItems = qr.data?.items ?? [];
  const qrStatus: ConnectionStatus = qrItems.some((c) => c.state === 'logged_out') ? 'reconnect' : qrItems.some((c) => c.state === 'closed' || c.last_error) ? 'attention' : qrItems.some((c) => c.state === 'open') ? 'connected' : 'disconnected';
  const qrOpen = qrItems.filter((c) => c.state === 'open').length;
  const qrSent = qrItems.reduce((n, c) => n + (c.volume?.sent_24h ?? 0), 0);
  const ghlStatus: ConnectionStatus = ghl.data?.status === 'needs_reconnect' ? 'reconnect' : ghl.data?.last_error ? 'attention' : ghl.data?.configured && ghl.data.status === 'active' ? 'connected' : 'disconnected';
  const calendarStatus: ConnectionStatus = calendar.data?.status === 'needs_reconnect' ? 'reconnect' : calendar.data?.last_error ? 'attention' : calendar.data?.status === 'connected' ? 'connected' : 'disconnected';
  const metaStatus: ConnectionStatus = meta.data?.last_error ? 'attention' : meta.data?.configured && meta.data.enabled ? 'connected' : 'disconnected';

  const shownNumbers = items.filter((c) => match(c.name, c.display_phone, c.verified_name, 'whatsapp oficial'));
  const showOfficialCard = match('whatsapp oficial', 'whatsapp', 'meta');
  const showPhone = match('telefonía', 'telefonia', 'llamadas');
  const showQr = match('whatsapp por qr', 'whatsapp', 'qr', 'no oficial');
  const showSocial = SOCIAL_CARDS.some((c) => match(c.name, ...c.words));
  const showGhl = match('gohighlevel', 'ghl', 'highlevel');
  const showMeta = match('api de conversiones de meta', 'meta', 'conversiones', 'capi', 'pixel');
  const showCalendar = match('calendario de google', 'google', 'calendario', 'agenda');
  const noChannels = shownNumbers.length === 0 && !showOfficialCard && !showQr && !showSocial && !showPhone;
  // Estado propio: hay consultas que se repiten solas y el botón no debe parpadear con ellas
  const refresh = (): void => {
    setRefreshing(true);
    void Promise.allSettled([q, qr, ghl, meta, calendar, metaApp, social].map((query) => query.refetch())).finally(() => setRefreshing(false));
  };
  const noIntegrations = !showGhl && !showMeta && !showCalendar;

  return (
    <div className="grid gap-5">
      <SettingsNav />
      <div className="flex flex-wrap items-end justify-between gap-3">
        <p className="max-w-[680px] text-[13.5px] text-muted">
          Conecta los canales por donde te escriben tus clientes y las integraciones con otras plataformas. Para WhatsApp oficial necesitas el ID de la cuenta, el ID del número y un token permanente que se generan en Meta (Meta Business › Usuarios del sistema).
        </p>
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          <div className="min-w-0 flex-1 sm:w-[260px] sm:flex-none"><Input aria-label="Buscar conexiones" type="search" placeholder="Buscar canal o integración" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
          <Button className={SMALL} loading={refreshing} onClick={refresh}>Actualizar estado</Button>
        </div>
      </div>

      {q.isPending ? <div className="grid place-items-center py-10 text-muted"><Spinner label="Cargando conexiones" /></div> : null}
      {q.isError ? <Alert>{friendlyError(q.error, 'Solo el administrador de la empresa puede ver y cambiar las conexiones.')} <Button variant="link" onClick={() => void q.refetch()}>Reintentar</Button></Alert> : null}
      {q.isSuccess && !vaultOk ? <Alert kind="info">Por ahora no se pueden guardar conexiones: la plataforma aún no tiene configurado el cifrado de credenciales. Avisa a soporte.</Alert> : null}
      <SocialOutcomeNotice />
      {error ? <Alert>{error}</Alert> : null}

      {q.isSuccess ? (
        <>
          <section aria-label="Canales" className="grid gap-3">
            <h2 className="text-[13px] font-bold uppercase tracking-wide text-muted">Canales</h2>
            {noChannels ? <p className="text-[13.5px] text-muted">Ningún canal coincide con «{search.trim()}».</p> : (
              <ul aria-label="Conexiones" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {shownNumbers.map((c) => <ChannelCard key={c.id} channel={c} queueName={queueName(c.queue_id)} onEdit={() => setDialog({ channel: c })} onTemplates={() => setTemplatesOf(c)} onError={setError} />)}
                {showOfficialCard ? (
                  <ConnectionCard
                    name="WhatsApp oficial"
                    logo="whatsapp"
                    category="Oficial"
                    description="API oficial de Meta: plantillas aprobadas y sin riesgo de bloqueo."
                    status={items.length > 0 ? 'connected' : 'disconnected'}
                    note={
                      <span className="grid gap-1">
                        <span className="text-muted">{items.length === 0 ? `Aún no hay números conectados.${vaultOk ? ' Conecta el primero con «Conectar un número».' : ''}` : `${items.length} ${items.length === 1 ? 'número conectado' : 'números conectados'}.`}</span>
                        {ownApp ? <span className={ownApp.verified_at ? 'text-muted' : 'font-medium text-warn'}>{ownApp.verified_at ? 'Con la app de Meta de tu empresa.' : 'La app de Meta de tu empresa aún no está verificada: termina los pasos en Meta.'}</span> : null}
                      </span>
                    }
                  >
                    <Button variant="primary" className={SMALL} disabled={!vaultOk} onClick={() => setDialog({})}>Conectar un número</Button>
                    {metaApp.isSuccess ? <Button className={SMALL} onClick={() => setAppOpen(true)}>App de Meta</Button> : null}
                    <Button className={SMALL} onClick={() => setPhoneOpen(true)}>Pedir teléfono</Button>
                  </ConnectionCard>
                ) : null}
                {showQr ? (
                  <ConnectionCard
                    name="WhatsApp por QR"
                    logo="qr"
                    badge="No oficial"
                    description="Vincula un número escaneando un QR, sin la API de Meta."
                    status={qr.isSuccess ? qrStatus : 'disconnected'}
                    details={qr.isSuccess ? (qrItems.length === 0 ? ['Aún no hay líneas vinculadas.'] : [`${qrOpen} de ${qrItems.length} ${qrItems.length === 1 ? 'línea conectada' : 'líneas conectadas'}`, `Mensajes enviados en 24 h: ${qrSent}`]) : []}
                    note={<span className="block rounded-lg border border-warn bg-warn-soft px-2.5 py-1.5 font-medium text-warn">{QR_CARD_WARNING}</span>}
                  >
                    <Button className={SMALL} aria-label="Gestionar WhatsApp por QR" onClick={() => document.getElementById('whatsapp-qr')?.scrollIntoView?.({ behavior: 'smooth' })}>Gestionar</Button>
                  </ConnectionCard>
                ) : null}
                <SocialCards match={match} onError={setError} queueName={queueName} />
                {showPhone ? <ConnectionCard name="Telefonía (llamadas)" logo="phone" status="soon" description="Números locales para llamar y recibir llamadas." details={['Disponible cuando se active la telefonía.']} /> : null}
              </ul>
            )}
          </section>

          <section aria-label="Integraciones" className="grid gap-3">
            <h2 className="text-[13px] font-bold uppercase tracking-wide text-muted">Integraciones</h2>
            {noIntegrations ? <p className="text-[13.5px] text-muted">Ninguna integración coincide con «{search.trim()}».</p> : (
              <ul aria-label="Lista de integraciones" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {showGhl ? (
                  <ConnectionCard
                    name="GoHighLevel"
                    logo="ghl"
                    category="Integración"
                    description="Contactos, etiquetas, mensajes e inscripción a flujos."
                    status={ghl.isSuccess ? ghlStatus : 'disconnected'}
                    details={ghl.data?.configured ? [ghl.data.location_id ? `Location ${masked(ghl.data.location_id)} · Private Token` : 'Private Token', ghl.data.last_check_at ? `Última comprobación: ${shortDateTime(ghl.data.last_check_at)}` : 'Aún sin comprobar'] : []}
                    note={ghl.data?.last_error ? <span className="text-crit">{ghl.data.last_error}</span> : undefined}
                  >
                    <IntegrationLink to="/settings/ghl" name="GoHighLevel" status={ghl.isSuccess ? ghlStatus : 'disconnected'} />
                  </ConnectionCard>
                ) : null}
                {showMeta ? (
                  <ConnectionCard
                    name="API de Conversiones de Meta"
                    logo="meta"
                    category="Meta"
                    description="Envía a Meta los eventos Lead, Schedule y Purchase de tus anuncios."
                    status={meta.isSuccess ? metaStatus : 'disconnected'}
                    details={meta.isSuccess ? (meta.data.configured ? [meta.data.dataset_id ? `Dataset ${meta.data.dataset_id}` : 'Sin dataset', meta.data.last_event_at ? `Último evento aceptado: ${shortDateTime(meta.data.last_event_at)}` : 'Meta aún no ha confirmado ningún evento'] : ['Falta el dataset y el token de la cuenta de Meta.']) : []}
                    note={meta.data?.last_error ? <span className="text-crit">{meta.data.last_error}</span> : undefined}
                  >
                    <IntegrationLink to="/settings/meta" name="la API de Conversiones" status={meta.isSuccess ? metaStatus : 'disconnected'} />
                  </ConnectionCard>
                ) : null}
                {showCalendar ? (
                  <ConnectionCard
                    name="Calendario de Google"
                    logo="google"
                    category="Google"
                    description="Cada cita aparece como un evento en tu Google Calendar."
                    status={calendar.isSuccess ? calendarStatus : 'disconnected'}
                    details={
                      calendarStatus === 'reconnect'
                        ? ['Las citas se guardan, pero no se envían a Google.']
                        : calendar.data?.status === 'connected'
                          ? [calendar.data.calendar_name ? `Calendario «${calendar.data.calendar_name}»` : 'Calendario conectado', calendar.data.sync ? `Citas por enviar: ${calendar.data.sync.pending} · con error: ${calendar.data.sync.failed}` : null]
                          : []
                    }
                    note={calendar.data?.last_error ? <span className="text-crit">{calendar.data.last_error}</span> : undefined}
                  >
                    <IntegrationLink to="/settings/calendar" name="Google Calendar" status={calendar.isSuccess ? calendarStatus : 'disconnected'} />
                  </ConnectionCard>
                ) : null}
              </ul>
            )}
          </section>

          <SendLimitsCard />

          <ConnectionHealth />

          {showMeta ? <NumberMessaging /> : null}

          {showQr ? <div id="whatsapp-qr"><QrSection /></div> : null}
        </>
      ) : null}

      {phoneOpen ? <PhoneRequestDialog onClose={() => setPhoneOpen(false)} /> : null}
      {appOpen ? <MetaAppDialog channels={items} onClose={() => setAppOpen(false)} /> : null}
      {templatesOf ? <TemplatesDialog channel={templatesOf} onClose={() => setTemplatesOf(null)} /> : null}
      {dialog ? <ChannelDialog {...(dialog.channel ? { channel: dialog.channel } : {})} onClose={() => setDialog(null)} /> : null}
    </div>
  );
}
