import { Link } from 'react-router-dom';
import type { TemplateList } from '../../lib/types';
import { Alert, Field, Input } from '../../ui/controls';
import type { Draft, Edit } from './formDraft';
import { areaCls, checkCls, selectCls, STEP_TITLE } from './parts';
import type { FormOptions } from './useForms';

type Agent = NonNullable<FormOptions['channels'][number]['agent']>;
const NOT_READY: Record<Exclude<Agent['sequence'], 'ready'>, string> = {
  agent_off: 'está apagado',
  disabled: 'tiene su secuencia de seguimiento apagada',
  no_steps: 'todavía no tiene pasos de seguimiento',
  needs_template: 'no tiene ninguna plantilla en sus pasos, y WhatsApp oficial solo deja escribirle con plantilla a quien aún no contesta',
};

function AiFollowUp({ d, edit, agent }: { d: Draft; edit: Edit; agent: Agent | null }) {
  return (
    <section aria-label="Agente de IA" className="grid gap-2 rounded-xl border border-line p-3">
      <label className={checkCls}><input type="checkbox" checked={d.follow_ai} disabled={!agent && !d.follow_ai} onChange={(e) => edit({ follow_ai: e.target.checked })} />Que el agente de IA le insista si no contesta</label>
      <p className="text-[12.5px] text-muted">
        {agent ? <>Después del primer mensaje, «{agent.name}» sigue los pasos que configuraste en su pestaña Seguimiento. Se detiene apenas la persona responde.</> : 'Esta conexión no tiene un agente de IA. Asígnale uno en Agentes IA para usar esta opción.'}
      </p>
      {agent && agent.sequence !== 'ready' && d.follow_ai ? <Alert kind="info">«{agent.name}» {NOT_READY[agent.sequence]}. El primer mensaje saldrá igual, pero nadie insistirá hasta que lo arregles en <Link to="/agents" className="font-semibold underline">Agentes IA</Link>.</Alert> : null}
    </section>
  );
}

/** Paso 3: qué pasa con cada lead apenas envía el formulario. Tarea para el asesor, primer mensaje de WhatsApp y, si no contesta, la secuencia del agente de IA. */
export function FollowUpStep({ d, edit, options, templates }: { d: Draft; edit: Edit; options: FormOptions | undefined; templates: TemplateList['items'] }) {
  const channels = options?.channels ?? [];
  const channel = channels.find((c) => c.id === d.follow_channel);
  const sendable = templates.filter((t) => t.sendable);
  const chosen = sendable.find((t) => t.id === d.follow_template);
  const pick = (id: string): void => {
    const t = sendable.find((x) => x.id === id);
    // Valores iniciales: el primer dato lleva el primer nombre de quien llenó el formulario
    edit({ follow_template: id, follow_params: t ? Object.fromEntries(t.variables.map((v, i) => [v.id, d.follow_params[v.id] ?? (i === 0 ? '{{primer_nombre}}' : '')])) : {} });
  };
  const pickChannel = (id: string): void => {
    const next = channels.find((c) => c.id === id);
    const text = next?.kind === 'qr' ? d.follow_text || 'Hola {{primer_nombre}}, recibimos tus datos. ¿En qué te podemos ayudar?' : '';
    edit({ follow_channel: id, follow_template: '', follow_params: {}, follow_text: text, follow_ai: d.follow_ai && Boolean(next?.agent) });
  };
  return (
    <div className="grid gap-4">
      <section aria-label="Tarea para el responsable" className="grid gap-1">
        <label className={checkCls}><input type="checkbox" checked={d.follow_task} onChange={(e) => edit({ follow_task: e.target.checked })} />Crear una tarea para el responsable del lead (vence en 1 hora)</label>
        <p className="text-[12.5px] text-muted">Es el aviso al asesor. Si el lead queda sin responsable, no se crea.</p>
      </section>
      <section aria-label="Primer mensaje de WhatsApp" className="grid gap-3">
        <h2 className={STEP_TITLE}>Primer mensaje por WhatsApp</h2>
        {options && channels.length === 0 ? <Alert kind="info">Aún no tienes una conexión de WhatsApp activa. Conéctala en Configuración › Conexiones.</Alert> : (
          <Field label="Conexión">
            {(p) => (
              <select {...p} className={selectCls} value={d.follow_channel} onChange={(e) => pickChannel(e.target.value)}>
                <option value="">Sin mensaje</option>
                {d.follow_channel && options && !channel ? <option value={d.follow_channel}>Una conexión que ya no está activa</option> : null}
                {channels.map((c) => <option key={c.id} value={c.id}>{c.name}{c.kind === 'qr' ? ' (QR)' : ''}</option>)}
              </select>
            )}
          </Field>
        )}
        {channel?.kind === 'official' ? (
          <Field label="Plantilla" hint="La primera vez, WhatsApp oficial pide una plantilla aprobada por Meta.">
            {(p) => <select {...p} className={selectCls} value={d.follow_template} onChange={(e) => pick(e.target.value)}><option value="">Elige una plantilla</option>{sendable.map((t) => <option key={t.id} value={t.id}>{t.name} ({t.language})</option>)}</select>}
          </Field>
        ) : null}
        {channel?.kind === 'official' && chosen ? (
          <div className="grid gap-2 rounded-xl border border-line p-3">
            <p className="text-[12.5px]"><b>Texto:</b> {chosen.body}</p>
            {chosen.variables.length === 0 ? <p className="text-[12.5px] text-muted">Esta plantilla no lleva variables.</p> : null}
            {chosen.variables.map((v) => (
              <Field key={v.id} label={`Variable «${v.key}»${v.part === 'header' ? ' (encabezado)' : v.part === 'button' ? ' (botón)' : ''}`} hint={'Puedes usar {{nombre}}, {{primer_nombre}} y {{formulario}}.' + (v.example ? ` Ejemplo de Meta: ${v.example}` : '')}>
                {(p) => <Input {...p} value={d.follow_params[v.id] ?? ''} maxLength={200} onChange={(e) => edit({ follow_params: { ...d.follow_params, [v.id]: e.target.value } })} />}
              </Field>
            ))}
          </div>
        ) : null}
        {channel?.kind === 'qr' ? (
          <Field label="Mensaje" hint="Puedes usar {{nombre}}, {{primer_nombre}} y {{formulario}}.">
            {(p) => <textarea {...p} className={areaCls} value={d.follow_text} maxLength={1000} onChange={(e) => edit({ follow_text: e.target.value })} />}
          </Field>
        ) : null}
        {channel ? <p className="text-[12.5px] text-muted">Si el mensaje no se puede enviar, el lead no se pierde: queda en tus contactos{d.follow_task ? ' con su tarea' : ''}.</p> : null}
      </section>
      {channel ? <AiFollowUp d={d} edit={edit} agent={channel.agent} /> : null}
    </div>
  );
}
