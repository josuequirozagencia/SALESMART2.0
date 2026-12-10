import { useState } from 'react';
import { friendlyError } from '../../lib/errors';
import { shortDateTime } from '../../lib/format';
import { Alert, Button, Spinner } from '../../ui/controls';
import { Pill } from '../../ui/Pill';
import { useChannelTemplates, useSyncTemplates } from '../channels/useChannels';
import { LibraryAssetPicker } from '../library/LibraryPicker';
import type { Template } from '../../lib/types';
import { NewTemplateDialog } from './NewTemplateDialog';
import { useDefaultTemplateMedia } from './useTemplates';
import { CATEGORY_KIND, CATEGORY_LABEL, STATUS_KIND, STATUS_LABEL } from './templateFormat';

const SMALL = '!px-3 !py-1.5 !text-[12.5px] max-md:!min-h-[44px]';
const CONTROL = 'w-full min-w-0 rounded-[10px] border border-line bg-surface px-3 py-2 text-[13.5px] max-md:min-h-[44px]';

const MEDIA_LABEL = { image: 'imagen', video: 'video', document: 'documento PDF' } as const;

/** El archivo por defecto de una plantilla con archivo en el encabezado (ADR-86): el de la biblioteca que se propone al enviarla. */
function DefaultFile({ channelId, t, canEdit }: { channelId: string; t: Template; canEdit: boolean }) {
  const media = useDefaultTemplateMedia(channelId);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string>();
  const format = t.header_media!;
  return (
    <div role="group" aria-label={`Archivo por defecto de ${t.name}`} className="grid gap-1.5 rounded-lg bg-accent-soft p-2.5 text-[12.5px]">
      <span>Lleva {format === 'image' ? 'una imagen' : format === 'video' ? 'un video' : 'un documento'} en el encabezado. {t.default_media ? <>Archivo por defecto: <b>{t.default_media.name}</b>.</> : 'Sin archivo por defecto: quien la envíe elegirá el archivo.'}</span>
      {canEdit ? (
        <span className="flex flex-wrap gap-2">
          <Button className={SMALL} aria-label={`${t.default_media ? 'Cambiar' : 'Elegir'} el archivo por defecto de ${t.name}`} onClick={() => { setError(undefined); setPicking(true); }}>{t.default_media ? 'Cambiar archivo' : 'Elegir archivo'}</Button>
          {t.default_media ? <Button className={SMALL} loading={media.clear.isPending} aria-label={`Quitar el archivo por defecto de ${t.name}`} onClick={() => media.clear.mutate(t.id, { onError: (e) => setError(friendlyError(e, 'No pudimos quitar el archivo.')) })}>Quitar</Button> : null}
        </span>
      ) : null}
      {error ? <Alert>{error}</Alert> : null}
      {picking ? (
        <LibraryAssetPicker
          title={`Archivo por defecto: ${MEDIA_LABEL[format]}`}
          kind={format}
          onPick={(a) => { setPicking(false); media.set.mutate({ templateId: t.id, assetId: a.id }, { onError: (e) => setError(friendlyError(e, 'No pudimos guardar el archivo.')) }); }}
          onClose={() => setPicking(false)}
        />
      ) : null}
    </div>
  );
}

/**
 * Las plantillas de una conexión de WhatsApp (M5.6a y 82.4a): lo que Meta tiene aprobado, en revisión o rechazado para ese número (con su motivo), «Sincronizar ahora» y
 * «Nueva plantilla». `connected: false`: solo se ven las que había.
 */
export function TemplatesPanel({ channelId, channelName, connected = true }: { channelId: string; channelName: string; connected?: boolean }) {
  const q = useChannelTemplates(channelId);
  const sync = useSyncTemplates(channelId);
  const [creating, setCreating] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string }>();
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const items = q.data?.items ?? [];
  const shown = items.filter((t) => (status === '' || t.status === status) && (search.trim() === '' || `${t.name} ${t.body}`.toLowerCase().includes(search.trim().toLowerCase())));

  function run() {
    setMessage(undefined);
    sync.mutate(undefined, {
      onSuccess: (r) => setMessage({ kind: 'ok', text: `Sincronizadas ${r.total} plantillas: ${r.added} nuevas, ${r.updated} con cambios y ${r.removed} que ya no están en Meta.` }),
      onError: (e) => setMessage({ kind: 'error', text: friendlyError(e, 'No pudimos sincronizar las plantillas.') }),
    });
  }

  return (
    <div className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[12.5px] text-muted">{q.data?.synced_at ? `Última sincronización: ${shortDateTime(q.data.synced_at)}` : 'Aún no se han sincronizado.'}</span>
        <span className="flex flex-wrap gap-2">
          <Button className={SMALL} loading={sync.isPending} disabled={!connected} onClick={run}>Sincronizar ahora</Button>
          <Button variant="primary" className={SMALL} disabled={!connected} onClick={() => { setMessage(undefined); setCreating(true); }}>Nueva plantilla</Button>
        </span>
      </div>
      {connected ? null : <Alert kind="info">Esta conexión está desconectada o desactivada: puedes ver sus plantillas, pero no sincronizar ni crear. Revísala en Configuración › Conexiones.</Alert>}
      {message ? <Alert kind={message.kind === 'ok' ? 'ok' : 'error'}>{message.text}</Alert> : null}
      {q.data?.sync_error ? <Alert>La última sincronización falló: {q.data.sync_error}</Alert> : null}
      {q.isPending ? <div className="grid place-items-center py-8 text-muted"><Spinner label="Cargando plantillas" /></div> : null}
      {q.isError ? <Alert>{friendlyError(q.error, 'No pudimos cargar las plantillas.')} <Button variant="link" onClick={() => void q.refetch()}>Reintentar</Button></Alert> : null}
      {q.isSuccess && items.length === 0 ? <p className="rounded-xl border border-dashed border-line p-4 text-center text-[13px] text-muted">Esta conexión no tiene plantillas todavía. Crea la primera o pulsa «Sincronizar ahora» si ya las tienes en Meta.</p> : null}
      {items.length > 0 ? (
        <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_180px]">
          <input type="search" aria-label="Buscar plantilla" placeholder="Buscar por nombre o texto" value={search} onChange={(e) => setSearch(e.target.value)} className={CONTROL} />
          <select aria-label="Estado" value={status} onChange={(e) => setStatus(e.target.value)} className={CONTROL}>
            <option value="">Todos los estados</option>
            {Object.entries(STATUS_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
      ) : null}
      {items.length > 0 && shown.length === 0 ? <p className="text-[13px] text-muted">No hay plantillas que coincidan.</p> : null}
      {shown.length > 0 ? (
        <ul aria-label="Plantillas de la conexión" className="grid min-w-0 gap-2">
          {shown.map((t) => (
            <li key={t.id} className="grid min-w-0 gap-1 rounded-xl border border-line bg-surface p-3">
              <span className="flex flex-wrap items-center gap-1.5">
                <b className="min-w-0 break-all font-mono text-[13px]">{t.name}</b>
                <Pill kind="muted">{t.language}</Pill>
                <Pill kind={CATEGORY_KIND[t.category] ?? 'muted'}>{CATEGORY_LABEL[t.category] ?? t.category}</Pill>
                <Pill kind={STATUS_KIND[t.status] ?? 'muted'}>{STATUS_LABEL[t.status] ?? t.status}</Pill>
                {t.header_media ? <Pill kind="muted">{`Con ${MEDIA_LABEL[t.header_media]}`}</Pill> : null}
                {t.sendable ? <Pill kind="ok">Se puede enviar</Pill> : t.header_media && t.inbox_sendable ? <Pill kind="ok">Se puede enviar desde el Inbox</Pill> : null}
              </span>
              <span className="line-clamp-3 whitespace-pre-wrap break-words text-[12.5px] text-muted">{t.body}</span>
              {t.header_media && t.inbox_sendable ? <DefaultFile channelId={channelId} t={t} canEdit={connected} /> : null}
              {!t.sendable && !(t.header_media && t.inbox_sendable) && (t.header_media ? t.inbox_unsupported_reason : t.unsupported_reason) ? <span className={`break-words text-[12.5px] ${t.status === 'rejected' ? 'text-crit' : 'text-warn'}`}>{t.header_media ? t.inbox_unsupported_reason : t.unsupported_reason}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {creating ? (
        <NewTemplateDialog
          channelId={channelId}
          channelName={channelName}
          onClose={() => setCreating(false)}
          onCreated={(t) => {
            setCreating(false);
            setMessage({ kind: 'ok', text: t.status === 'approved' ? `Meta aprobó la plantilla «${t.name}».` : `La plantilla «${t.name}» quedó en revisión de Meta. Se actualiza sola cada 30 minutos, o pulsa «Sincronizar ahora».` });
          }}
        />
      ) : null}
    </div>
  );
}
