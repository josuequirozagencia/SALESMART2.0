import { useState } from 'react';
import { friendlyError } from '../../lib/errors';
import { shortDateTime } from '../../lib/format';
import { Alert, Button, Spinner } from '../../ui/controls';
import { Pill } from '../../ui/Pill';
import { useChannelTemplates, useSyncTemplates } from '../channels/useChannels';
import { NewTemplateDialog } from './NewTemplateDialog';
import { CATEGORY_KIND, CATEGORY_LABEL, STATUS_KIND, STATUS_LABEL } from './templateFormat';

const SMALL = '!px-3 !py-1.5 !text-[12.5px] max-md:!min-h-[44px]';
const CONTROL = 'w-full min-w-0 rounded-[10px] border border-line bg-surface px-3 py-2 text-[13.5px] max-md:min-h-[44px]';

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
                {t.sendable ? <Pill kind="ok">Se puede enviar</Pill> : null}
              </span>
              <span className="line-clamp-3 whitespace-pre-wrap break-words text-[12.5px] text-muted">{t.body}</span>
              {!t.sendable && t.unsupported_reason ? <span className={`break-words text-[12.5px] ${t.status === 'rejected' ? 'text-crit' : 'text-warn'}`}>{t.unsupported_reason}</span> : null}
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
