import { Field } from '../../ui/controls';
import { usePipelines } from '../pipelines/usePipelines';
import { useQueues } from '../queues/useQueues';
import { useTags } from '../tags/useTags';
import type { Draft, Edit } from './formDraft';
import { selectCls } from './parts';
import type { FormOptions } from './useForms';

/** Paso 2: adónde va cada lead. El asesor, el departamento, la etapa donde queda su oportunidad y una etiqueta. */
export function DestinationStep({ d, edit, options }: { d: Draft; edit: Edit; options: FormOptions | undefined }) {
  const queues = useQueues().data?.items ?? [];
  const pipelines = usePipelines().data?.items ?? [];
  const tags = (useTags().data?.items ?? []).filter((t) => !t.is_system);
  const advisors = options?.advisors ?? [];
  const stages = (pipelines.find((p) => p.id === d.pipeline_id)?.stages ?? []).filter((s) => s.kind === 'open' && !s.is_hidden);
  return (
    <section aria-label="Destino del lead" className="grid gap-3">
      <p className="text-[13px] text-muted">Cada persona que envía el formulario queda como contacto, con su oportunidad abierta donde elijas.</p>
      <Field label="Asesor" hint={d.owner_id ? 'Recibe todos los leads de este formulario. Si el contacto ya tenía un responsable, se queda con él.' : 'El departamento elige a quién le toca con su regla de reparto.'}>
        {(p) => (
          <select {...p} className={selectCls} value={d.owner_id} onChange={(e) => edit({ owner_id: e.target.value })}>
            <option value="">Que lo reparta el departamento</option>
            {d.owner_id && options && !advisors.some((a) => a.id === d.owner_id) ? <option value={d.owner_id}>Alguien que ya no recibe leads</option> : null}
            {advisors.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        )}
      </Field>
      {d.owner_id && options && !advisors.some((a) => a.id === d.owner_id) ? <p className="text-[12.5px] text-warn">Esa persona ya no puede recibir leads: los reparte el departamento hasta que elijas a otra.</p> : null}
      <Field label="Departamento" hint={d.owner_id ? 'Donde se atiende la conversación.' : 'Sin departamento ni asesor, el lead queda sin responsable.'}>
        {(p) => <select {...p} className={selectCls} value={d.queue_id} onChange={(e) => edit({ queue_id: e.target.value })}><option value="">Sin departamento</option>{queues.map((q) => <option key={q.id} value={q.id}>{q.name}</option>)}</select>}
      </Field>
      <div className="grid gap-3 min-[560px]:grid-cols-2">
        <Field label="Pipeline" hint="Donde se abre la oportunidad.">
          {(p) => <select {...p} className={selectCls} value={d.pipeline_id} onChange={(e) => edit({ pipeline_id: e.target.value, stage_id: '' })}><option value="">El primer pipeline</option>{pipelines.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>}
        </Field>
        <Field label="Etapa">
          {(p) => <select {...p} className={selectCls} value={d.stage_id} disabled={!d.pipeline_id} onChange={(e) => edit({ stage_id: e.target.value })}><option value="">La primera etapa abierta</option>{stages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>}
        </Field>
      </div>
      <Field label="Etiqueta adicional" hint="Se pone a todos los que envían este formulario.">
        {(p) => <select {...p} className={selectCls} value={d.extra_tag_id} onChange={(e) => edit({ extra_tag_id: e.target.value })}><option value="">Ninguna</option>{tags.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>}
      </Field>
      <label className="flex items-start gap-2 rounded-xl border border-line p-3 text-[13.5px]">
        <input type="checkbox" className="mt-1" aria-label="Marcar «Registro completado» al enviar" checked={d.mark_registration} onChange={(e) => edit({ mark_registration: e.target.checked })} />
        <span>
          <b>Marcar «Registro completado» al enviar</b>
          <span className="block text-[12.5px] text-muted">{d.mark_registration
            ? 'Todos los que envían reciben la etiqueta «Registro completado» y su evento (CompleteRegistration) sale a Meta con los datos del anuncio que los trajo.'
            : 'Enciéndelo si quieres que Meta optimice tus campañas con las personas que terminan el formulario.'}</span>
        </span>
      </label>
      <label className="flex items-start gap-2 rounded-xl border border-line p-3 text-[13.5px]">
        <input type="checkbox" className="mt-1" aria-label="Marcar como Lead al enviar" checked={d.mark_lead} onChange={(e) => edit({ mark_lead: e.target.checked })} />
        <span>
          <b>Marcar como Lead al enviar</b>
          <span className="block text-[12.5px] text-muted">{d.mark_lead
            ? 'Todos los que envían reciben la etiqueta «Lead» y su evento sale a Meta, califiquen o no.'
            : 'Nadie queda como Lead solo por enviar. Pon la etiqueta «Lead» a mano o con una automatización: en ese momento sale el evento a Meta, con los datos del anuncio que trajo a la persona.'}</span>
        </span>
      </label>
    </section>
  );
}
