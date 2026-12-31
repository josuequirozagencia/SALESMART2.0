import { useState } from 'react';
import { friendlyError } from '../../lib/errors';
import { shortDateTime } from '../../lib/format';
import { Alert, Button, Field, Input, Spinner } from '../../ui/controls';
import { Pill, type PillKind } from '../../ui/Pill';
import { SettingsNav } from '../app/SettingsNav';
import { BranchCard } from './BranchCard';
import { NewBranchDialog } from './BranchDialog';
import { DepartmentPixels } from './DepartmentPixels';
import { metaReason } from './metaText';
import { useMessagingDataset, useMetaBranches, useMetaEvents, useMetaSettings, useRetryAllMetaEvents, useRetryMetaEvent, useSaveMeta, useTestMeta, type EventStatusFilter, type MetaBranches, type MetaEvent, type MetaSettings } from './useMeta';

const SMALL = '!px-3 !py-1.5 !text-[12.5px]';
const selectCls = 'rounded-[10px] border border-line bg-surface px-3 py-[9px] text-[13.5px] font-normal text-fg';
const STATUS: Record<MetaEvent['status'], { label: string; kind: PillKind }> = {
  pending: { label: 'Pendiente', kind: 'info' },
  sent: { label: 'Enviado', kind: 'ok' },
  skipped: { label: 'Omitido', kind: 'muted' },
  blocked: { label: 'Bloqueado', kind: 'warn' },
  failed: { label: 'Falló', kind: 'crit' },
  expired: { label: 'Vencido', kind: 'muted' },
  cancelled: { label: 'Cancelado', kind: 'muted' },
  held: { label: 'Espera la etiqueta Lead', kind: 'muted' },
};
const TYPE_LABEL: Record<MetaEvent['type'], string> = { Lead: 'Lead', CompleteRegistration: 'Registro completado (CompleteRegistration)', Schedule: 'Cita (Schedule)', Purchase: 'Compra (Purchase)', SaleCanceled: 'Venta cancelada' };
const GRACE_CHOICES = [0, 15, 30, 60, 120, 360, 720, 1440];
const graceLabel = (m: number): string => (m === 0 ? 'Al instante' : m < 60 ? `${m} minutos` : m % 60 === 0 ? `${m / 60} ${m === 60 ? 'hora' : 'horas'}` : `${m} minutos`);

/** Conexión con la API de Conversiones: dataset, token (se guarda cifrado y nunca se muestra), ventana de gracia del Purchase y código de «Eventos de prueba». */
function ConnectionForm({ s, embedded = false }: { s: MetaSettings; embedded?: boolean }) {
  const save = useSaveMeta();
  const test = useTestMeta();
  const ensure = useMessagingDataset();
  const [dataset, setDataset] = useState(s.dataset_id ?? '');
  const [waba, setWaba] = useState(s.waba_id ?? '');
  const [messaging, setMessaging] = useState(s.messaging_dataset_id ?? '');
  const [token, setToken] = useState('');
  const [grace, setGrace] = useState(s.grace_minutes);
  const [code, setCode] = useState(s.test_event_code ?? '');
  const [enabled, setEnabled] = useState(s.configured ? s.enabled : true);
  const [noClick, setNoClick] = useState(s.lead_without_click ?? false);
  const [errors, setErrors] = useState<Partial<Record<'dataset' | 'token' | 'code' | 'waba' | 'messaging', string>>>({});
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const submit = (): void => {
    const e: typeof errors = {};
    if (!/^\d{5,30}$/.test(dataset.trim())) e.dataset = 'El identificador del dataset son solo dígitos';
    const changedDataset = s.configured && dataset.trim() !== s.dataset_id;
    if ((!s.configured || changedDataset) && token.trim() === '') e.token = changedDataset ? 'Al cambiar de dataset pega también su token' : 'Pega el token de acceso del dataset';
    else if (token.trim() !== '' && (token.trim().length < 20 || /\s/.test(token.trim()))) e.token = 'El token no parece válido (sin espacios, al menos 20 caracteres)';
    if (code.trim() !== '' && !/^[A-Za-z0-9_-]{1,40}$/.test(code.trim())) e.code = 'Solo letras, números, guion y guion bajo';
    if (waba.trim() !== '' && !/^\d{5,30}$/.test(waba.trim())) e.waba = 'El identificador de la cuenta son solo dígitos';
    if (messaging.trim() !== '' && !/^\d{5,30}$/.test(messaging.trim())) e.messaging = 'El identificador del dataset son solo dígitos';
    setErrors(e);
    setError(undefined);
    setNotice(undefined);
    if (Object.keys(e).length > 0) return;
    save.mutate(
      {
        dataset_id: dataset.trim(),
        ...(token.trim() ? { access_token: token.trim() } : {}),
        // Solo si cambiaron: así no se pisa lo que otra pestaña o el botón «Crear o recuperar» ya guardó
        ...(waba.trim() !== (s.waba_id ?? '') ? { waba_id: waba.trim() === '' ? null : waba.trim() } : {}),
        ...(messaging.trim() !== (s.messaging_dataset_id ?? '') ? { messaging_dataset_id: messaging.trim() === '' ? null : messaging.trim() } : {}),
        grace_minutes: grace,
        test_event_code: code.trim() === '' ? null : code.trim(),
        enabled,
        ...(noClick !== (s.lead_without_click ?? false) ? { lead_without_click: noClick } : {}),
      },
      { onSuccess: () => { setToken(''); setNotice(token.trim() ? 'Conexión guardada: Meta aceptó el token.' : 'Cambios guardados.'); }, onError: (err) => setError(metaReason(err, 'No se pudo guardar la conexión')) },
    );
  };

  const createMessaging = (): void => {
    setError(undefined);
    setNotice(undefined);
    ensure.mutate(waba.trim(), {
      onSuccess: (r) => { setWaba(r.waba_id ?? waba.trim()); setMessaging(r.messaging_dataset_id ?? ''); setNotice('Listo: Meta dio el dataset de mensajes y quedó guardado junto con la cuenta.'); },
      onError: (err) => setError(metaReason(err, 'No se pudo obtener el dataset de mensajes')),
    });
  };
  const wabaOk = /^\d{5,30}$/.test(waba.trim());

  return (
    <section aria-label="Conexión con Meta" className={embedded ? 'grid gap-3' : 'grid gap-3 rounded-2xl border border-line bg-surface p-4'}>
      <div>
        <b className={embedded ? 'text-[13.5px]' : 'text-[15px]'}>{embedded ? 'Pixel de la empresa' : 'API de Conversiones'}</b>
        <p className="text-[12.5px] text-muted">{embedded ? 'La espera antes de enviar la compra y el interruptor de envío valen para todas las sucursales.' : 'Envía a Meta los Lead, las citas y las compras de tus ventas para medir y optimizar tus anuncios. Usa el dataset (pixel) de tu Events Manager. El token se guarda cifrado y no se vuelve a mostrar.'}</p>
      </div>
      {!s.available ? <Alert>El servidor aún no puede conectarse con Meta (falta el cifrado de credenciales o el envío). Avisa a soporte.</Alert> : null}
      {!embedded && s.configured && s.last_error ? <Alert>{s.last_error}. Corrige la conexión y reintenta los eventos bloqueados abajo.</Alert> : null}
      {s.configured ? (
        <p className="text-[12.5px] text-muted">
          Token guardado: <span className="font-mono">••••{s.token_last4}</span>
          {s.last_check_at ? ` · token comprobado ${shortDateTime(s.last_check_at)}` : ''}
          {s.last_event_at === undefined ? '' : s.last_event_at ? ` · último evento aceptado por Meta ${shortDateTime(s.last_event_at)}` : ' · Meta todavía no ha aceptado ningún evento'}
        </p>
      ) : null}

      <div className="grid items-start gap-3 sm:grid-cols-2">
        <Field label="Identificador del dataset (pixel)" error={errors.dataset}>{(f) => <Input {...f} inputMode="numeric" value={dataset} onChange={(e) => setDataset(e.target.value)} placeholder="123456789012345" />}</Field>
        <Field label={s.configured ? 'Token de acceso (déjalo vacío para conservar el guardado)' : 'Token de acceso'} error={errors.token}>{(f) => <Input {...f} type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />}</Field>
      </div>
      <fieldset className="grid gap-3 rounded-xl border border-line p-3">
        <legend className="px-1 text-[13px] font-semibold">Mensajes de WhatsApp (anuncios que llevan al chat)</legend>
        <p className="text-[12.5px] text-muted">Meta pide un dataset ligado a tu cuenta de WhatsApp Business para los Lead y compras que salen de los chats, también si conectas por QR. Si lo dejas vacío, se usa el dataset de arriba. El token debe tener los permisos <span className="font-mono">whatsapp_business_management</span> y <span className="font-mono">whatsapp_business_manage_events</span>.</p>
        <div className="grid items-start gap-3 sm:grid-cols-2">
          <Field label="Cuenta de WhatsApp Business (ID)" error={errors.waba} hint="Está en Configuración del negocio de Meta › Cuentas › Cuentas de WhatsApp.">{(f) => <Input {...f} inputMode="numeric" value={waba} onChange={(e) => setWaba(e.target.value)} placeholder="935383352872554" />}</Field>
          <Field label="Dataset de mensajes" error={errors.messaging} hint="Lo da Meta al pulsar el botón; también puedes pegarlo si ya lo tienes.">{(f) => <Input {...f} inputMode="numeric" value={messaging} onChange={(e) => setMessaging(e.target.value)} placeholder="1030123066792188" />}</Field>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[12px] text-muted">{s.configured ? 'Usa el token guardado.' : 'Guarda primero la conexión con su token.'}</span>
          <Button loading={ensure.isPending} disabled={!s.configured || !wabaOk} onClick={createMessaging}>Crear o recuperar el dataset de mensajes</Button>
        </div>
      </fieldset>
      <div className="grid items-start gap-3 sm:grid-cols-2">
        <Field label="Esperar antes de enviar la compra" hint="Si la venta se anula dentro de este tiempo, Meta nunca recibe la compra.">
          {(f) => (
            <select {...f} value={grace} onChange={(e) => setGrace(Number(e.target.value))} className={`${selectCls} w-full`}>
              {[...new Set([...GRACE_CHOICES, grace])].sort((a, b) => a - b).map((m) => <option key={m} value={m}>{graceLabel(m)}</option>)}
            </select>
          )}
        </Field>
        <Field label="Código de «Eventos de prueba» (opcional)" error={errors.code} hint="Mientras lo tengas puesto, Meta muestra los eventos en la pestaña de pruebas y no los cuenta. Quítalo para producción.">
          {(f) => <Input {...f} value={code} maxLength={40} onChange={(e) => setCode(e.target.value)} placeholder="TEST12345" />}
        </Field>
      </div>
      <label className="flex items-center gap-2 text-[13.5px]">
        <input type="checkbox" aria-label="Enviar eventos a Meta" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        <span><b>Enviar eventos a Meta</b><span className="block text-[12px] text-muted">Apagado: los eventos se acumulan como pendientes (Meta solo acepta los de los últimos 7 días).</span></span>
      </label>
      <label className="flex items-center gap-2 text-[13.5px]">
        <input type="checkbox" aria-label="Enviar también los Lead sin clic de anuncio" checked={noClick} onChange={(e) => setNoClick(e.target.checked)} />
        <span><b>Enviar también los Lead sin clic de anuncio</b><span className="block text-[12px] text-muted">Para quien llegó a WhatsApp desde tu página: al recibir la etiqueta «Lead», su evento sale al pixel con el teléfono y el correo cifrados, y Meta busca a la persona. Incluye a quienes no vinieron de un anuncio. Apagado: ese Lead se omite.</span></span>
      </label>
      {error ? <Alert>{error}</Alert> : null}
      {notice ? <Alert kind="ok">{notice}</Alert> : null}
      {test.isSuccess ? <Alert kind="ok">Conexión correcta{test.data.dataset_name ? `: «${test.data.dataset_name}»` : ''}{test.data.messaging_dataset_name ? ` · dataset de mensajes: «${test.data.messaging_dataset_name}»` : ''}.</Alert> : null}
      {test.isError ? <Alert>{metaReason(test.error, 'No se pudo comprobar la conexión')}</Alert> : null}
      <div className="flex flex-wrap justify-end gap-2">
        {s.configured ? <Button loading={test.isPending} onClick={() => { setNotice(undefined); test.reset(); test.mutate(); }}>Probar conexión</Button> : null}
        <Button variant="primary" loading={save.isPending} disabled={!s.available} onClick={submit}>Guardar</Button>
      </div>
    </section>
  );
}

/** Qué pasó con este evento: cuándo lo aceptó Meta, a qué dataset fue, con o sin código de prueba y su código de seguimiento (lo que pide el soporte de Meta). */
function Delivery({ e }: { e: MetaEvent }) {
  const d = e.delivery;
  const sent = e.status === 'sent';
  if (!d) return sent && e.sent_at ? <span className="block text-[12px] text-muted">Enviado el {shortDateTime(e.sent_at)} · sin más detalle (salió antes de guardar estos datos)</span> : null;
  if (!sent && e.status !== 'failed' && e.status !== 'blocked' && e.status !== 'pending') return null;
  return (
    <span className="block text-[12px] text-muted [overflow-wrap:anywhere]">
      {sent && e.sent_at ? `Meta lo aceptó el ${shortDateTime(e.sent_at)}` : 'Último intento'} · dataset <span className="font-mono">{d.dataset_id}</span> · {d.test_code ? <>con código de prueba <span className="font-mono">{d.test_code}</span></> : 'sin código de prueba'}
      {d.trace_id ? <> · seguimiento de Meta <span className="font-mono">{d.trace_id}</span></> : null}
    </span>
  );
}

/** Panel de eventos enviados a Meta: estado de cada uno, el motivo si no salió y el reintento de los fallidos o bloqueados. */
function EventsPanel({ counts }: { counts: Record<string, number> }) {
  const [status, setStatus] = useState<EventStatusFilter>('');
  const [limit, setLimit] = useState(30);
  const q = useMetaEvents(status, limit);
  const retry = useRetryMetaEvent();
  const retryAll = useRetryAllMetaEvents();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const items = q.data?.items ?? [];
  const attention = (counts['failed'] ?? 0) + (counts['blocked'] ?? 0);
  return (
    <section aria-label="Eventos enviados a Meta" className="grid gap-3 rounded-2xl border border-line bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <b className="text-[15px]">Eventos enviados a Meta</b>
        <label className="flex items-center gap-2 text-[13px]">Estado
          <select value={status} onChange={(e) => { setStatus(e.target.value as EventStatusFilter); setLimit(30); }} className={selectCls}>
            <option value="">Todos</option>
            {Object.entries(STATUS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
          </select>
        </label>
      </div>
      {attention > 0 ? (
        <Alert>
          {attention} evento(s) fallido(s) o bloqueado(s): revisa el motivo y reintenta.{' '}
          <Button variant="link" loading={retryAll.isPending} onClick={() => { setError(undefined); setNotice(undefined); retryAll.mutate(undefined, { onSuccess: (r) => setNotice(`${r.requeued} evento(s) vuelven a la cola${r.expired > 0 ? ` y ${r.expired} pasan a «vencido» (Meta ya no acepta los de más de 7 días)` : ''}.`), onError: (err) => setError(friendlyError(err, 'No se pudo reintentar')) }); }}>Reintentar todos</Button>
        </Alert>
      ) : null}
      {notice ? <Alert kind="ok">{notice}</Alert> : null}
      {q.isPending ? <div className="grid place-items-center py-6 text-muted"><Spinner label="Cargando eventos" /></div> : null}
      {q.isError ? <Alert>{friendlyError(q.error, 'No se pudieron cargar los eventos')}</Alert> : null}
      {q.isSuccess && items.length === 0 ? <p className="py-4 text-center text-[13px] text-muted">Todavía no hay eventos. Aparecen cuando alguien llega por un anuncio, agenda o compra.</p> : null}
      {items.length > 0 ? (
        <ul className="grid gap-2" aria-label="Eventos">
          {items.map((e) => (
            <li key={e.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line px-3 py-2 text-[13px]">
              <span className="min-w-0">
                <b>{TYPE_LABEL[e.type]}</b> · {e.contact?.name ?? 'Contacto'} <span className="text-muted">· {shortDateTime(e.created_at)}</span>
                {e.target ? <span className="block text-[12px] text-muted">{[e.department?.name, e.branch?.name, e.target === 'messaging' ? `Mensajería${e.connection ? ` de ${e.connection.name}` : ''}` : 'Pixel'].filter(Boolean).join(' · ')}</span> : null}
                <Delivery e={e} />
                {e.last_error ? <span className="block text-[12px] text-crit">{e.last_error}</span> : null}
                {e.status === 'pending' ? <span className="block text-[12px] text-muted">Sale a partir de {shortDateTime(e.send_after)}{e.attempts > 0 ? ` · ${e.attempts} intento(s)` : ''}</span> : null}
              </span>
              <span className="flex items-center gap-2">
                <Pill kind={STATUS[e.status].kind}>{STATUS[e.status].label}</Pill>
                {e.can_retry ? <Button className={SMALL} aria-label={`Reintentar el evento de ${e.contact?.name ?? 'contacto'}`} loading={retry.isPending && retry.variables === e.id} onClick={() => { setError(undefined); retry.mutate(e.id, { onError: (err) => setError(friendlyError(err, 'No se pudo reintentar')) }); }}>Reintentar</Button> : null}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {error ? <Alert>{error}</Alert> : null}
      {q.data?.next_cursor ? <div className="grid place-items-center"><Button className={SMALL} onClick={() => setLimit(Math.min(limit + 30, 50))} disabled={limit >= 50}>Ver más</Button></div> : null}
    </section>
  );
}

/** Las sucursales conectadas (ADR-90): una tarjeta por cada una; la por omisión lleva dentro el formulario de la empresa. */
function Branches({ data, settings }: { data: MetaBranches; settings: MetaSettings }) {
  const [adding, setAdding] = useState(false);
  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-[640px]">
          <h1 className="text-[20px] font-bold">API de Conversiones</h1>
          <p className="text-[13px] text-muted">Cada sucursal tiene su propio pixel y su propio dataset de mensajería de WhatsApp. El chat sigue centralizado para todo el equipo comercial; solo las señales que le llegan a Meta van separadas por sucursal.</p>
        </div>
        <Button variant="primary" disabled={!data.available} onClick={() => setAdding(true)}>+ Agregar sucursal</Button>
      </div>
      <section aria-label="Sucursales conectadas" className="grid gap-3">
        <h2 className="text-[13px] font-bold uppercase tracking-wide text-muted">Sucursales conectadas</h2>
        <ul className="grid gap-3">
          {data.branches.map((b) => (
            <BranchCard key={b.id} branch={b} connections={data.connections} companyDataset={settings.messaging_dataset_id} initiallyOpen={data.branches.length === 1}>
              {b.is_default ? <ConnectionForm s={settings} embedded /> : undefined}
            </BranchCard>
          ))}
        </ul>
        <Button variant="link" className="justify-self-center" disabled={!data.available} onClick={() => setAdding(true)}>+ Agregar otra sucursal</Button>
      </section>
      <DepartmentPixels data={data} />
      {adding ? <NewBranchDialog onClose={() => setAdding(false)} /> : null}
    </>
  );
}

/** Configuración › Meta (M6.4, ADR-45/51/90): la conexión de la empresa con la API de Conversiones, sus sucursales y el panel de eventos. Solo el administrador de la empresa. */
export function MetaPage() {
  const q = useMetaSettings();
  const branches = useMetaBranches();
  const data = branches.data;
  const withBranches = !!data?.configured && (data.branches?.length ?? 0) > 0;
  return (
    <div className="grid gap-4">
      <SettingsNav />
      {q.isPending || branches.isPending ? <div className="grid place-items-center py-10 text-muted"><Spinner label="Cargando" /></div> : null}
      {q.isError ? <Alert>{friendlyError(q.error, 'Solo el administrador de la empresa puede ver y cambiar esto.')} <Button variant="link" onClick={() => void q.refetch()}>Reintentar</Button></Alert> : null}
      {/* Antes de configurar el primer pixel (o si no se pudieron leer las sucursales) se ve el formulario de siempre */}
      {q.data && !branches.isPending ? (withBranches ? <Branches data={data} settings={q.data} /> : <ConnectionForm s={q.data} />) : null}
      {q.data ? <EventsPanel counts={q.data.counts} /> : null}
    </div>
  );
}
