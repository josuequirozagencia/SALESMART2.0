import { Link, useSearchParams } from 'react-router-dom';
import { friendlyError } from '../../lib/errors';
import { Alert, Button, Spinner } from '../../ui/controls';
import { SettingsNav } from '../app/SettingsNav';
import { TemplatesPanel } from './TemplatesPanel';
import { useTemplateChannels } from './useTemplates';

const VIA = { meta: 'WhatsApp oficial', zernio: 'vía Zernio' } as const;

/** Configuración › Plantillas (82.4a, ADR-82): las plantillas de cada conexión de WhatsApp de la empresa; aquí se ven, se sincronizan y se crean. */
export function TemplatesPage() {
  const q = useTemplateChannels();
  const [params, setParams] = useSearchParams();
  const channels = q.data?.items ?? [];
  const chosen = channels.find((c) => c.id === params.get('channel')) ?? channels[0];

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <SettingsNav />
      <div>
        <h2 className="text-[17px] font-bold">Plantillas de WhatsApp</h2>
        <p className="mt-0.5 max-w-[75ch] text-[13px] text-muted">Con una plantilla aprobada por Meta puedes escribirle a un cliente aunque hayan pasado más de 24 horas desde su último mensaje. Meta cobra cada envío según la categoría.</p>
      </div>
      {q.isPending ? <div className="grid place-items-center py-8 text-muted"><Spinner label="Cargando conexiones" /></div> : null}
      {q.isError ? <Alert>{friendlyError(q.error, 'No pudimos cargar las conexiones.')} <Button variant="link" onClick={() => void q.refetch()}>Reintentar</Button></Alert> : null}
      {q.isSuccess && !chosen ? (
        <p className="rounded-xl border border-dashed border-line p-4 text-center text-[13px] text-muted">
          Aún no hay ninguna cuenta de WhatsApp que admita plantillas (oficial o vía Zernio). <Link to="/settings/connections" className="font-semibold text-accent hover:underline">Ir a Conexiones</Link>
        </p>
      ) : null}
      {chosen ? (
        <>
          <label className="grid w-full max-w-[460px] gap-1 text-[12.5px] font-semibold">
            Cuenta de WhatsApp
            <select value={chosen.id} onChange={(e) => setParams({ channel: e.target.value }, { replace: true })} className="w-full min-w-0 rounded-[11px] border border-line-strong bg-surface px-3 py-[11px] text-[14px] font-normal">
              {channels.map((c) => <option key={c.id} value={c.id}>{`${c.name}${c.detail && c.detail !== c.name ? ` · ${c.detail}` : ''} (${VIA[c.via]}${c.connected ? '' : ', desconectada'})`}</option>)}
            </select>
          </label>
          <TemplatesPanel key={chosen.id} channelId={chosen.id} channelName={chosen.name} connected={chosen.connected} />
        </>
      ) : null}
    </div>
  );
}
