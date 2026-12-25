import { useState } from 'react';
import { friendlyDetailError, friendlyError } from '../../lib/errors';
import { Alert, Button, Field, Spinner } from '../../ui/controls';
import { ApiError } from '../../lib/api';
import { REASON_LABEL, useFollowUpFilePreview, useFollowUps, useFollowUpStages, useRemoveFollowUpFile, useSaveFollowUps, useUploadFollowUpFile, type FollowUpFile, type FollowUpMode, type FollowUps, type StepTemplate, type TemplateChannel } from './useFollowUps';

const selectCls = 'w-full rounded-[10px] border border-line bg-surface px-3 py-[11px] text-[14px] font-normal text-fg';
const areaCls = 'min-h-[80px] w-full rounded-[10px] border border-line bg-surface px-3 py-2.5 text-[14px] font-normal text-fg';
const inputCls = 'w-full rounded-[10px] border border-line bg-surface px-3 py-[11px] text-[14px] font-normal text-fg';
const MAX_STEPS = 5;
const MIN_MINUTES = 5;
const MAX_MINUTES = 7 * 24 * 60;
const MAX_TEXT = 1000;

type Unit = 'minutes' | 'hours' | 'days';
const UNIT_MIN: Record<Unit, number> = { minutes: 1, hours: 60, days: 1440 };
const UNIT_LABEL: Record<Unit, string> = { minutes: 'minutos', hours: 'horas', days: 'días' };

interface Draft { amount: string; unit: Unit; mode: FollowUpMode; text: string; automation: string; files: FollowUpFile[]; templates: StepTemplate[] }

const WINDOW_MINUTES = 24 * 60;
const WINDOW_NOTICE = 'Después de 24 h por WhatsApp oficial solo puedes enviar una plantilla: este paso cae fuera de la ventana, así que no puede llevar archivos.';
const GHL_NOTICE = 'Por GoHighLevel solo se pueden enviar mensajes de texto: este agente atiende una conexión de GoHighLevel, así que los pasos no pueden llevar archivos.';
const KIND_NAME: Record<FollowUpFile['kind'], string> = { image: 'imagen', video: 'video', audio: 'audio', document: 'documento' };
const KIND_ICON: Record<FollowUpFile['kind'], string> = { image: '🖼', video: '🎞', audio: '🎙', document: '📄' };

/** Tamaño legible: KB hasta 1 MB y MB después. */
export function sizeLabel(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1).replace(/\.0$/, '') : Math.round(mb)} MB`;
}

/** La espera acumulada (en minutos) hasta cada paso, contada desde que el agente respondió. */
const cumulative = (steps: Draft[]): number[] => {
  let total = 0;
  return steps.map((s) => (total += minutesOf(s)));
};

/** Lo que saldría de un paso con archivos, en orden (la vista «en seco»): el texto va de pie del primer archivo salvo que sea audio, que no lleva pie. */
export function dryRun(text: string, files: FollowUpFile[]): string[] {
  if (files.length === 0) return [];
  const audioFirst = files[0]!.kind === 'audio';
  const lines: string[] = [];
  if (audioFirst) lines.push('Un mensaje con el texto');
  files.forEach((f, i) => lines.push(`${KIND_NAME[f.kind][0]!.toUpperCase()}${KIND_NAME[f.kind].slice(1)} «${f.filename}»${i === 0 && !audioFirst && text.trim() !== '' ? ' con el texto de pie' : ''}`));
  return lines;
}

/** Muestra una cantidad de minutos con la unidad más grande que la divide exacto. */
function split(minutes: number): { amount: string; unit: Unit } {
  if (minutes % 1440 === 0) return { amount: String(minutes / 1440), unit: 'days' };
  if (minutes % 60 === 0) return { amount: String(minutes / 60), unit: 'hours' };
  return { amount: String(minutes), unit: 'minutes' };
}

const fromServer = (d: FollowUps): Draft[] => {
  // Una plantilla de una conexión que el agente ya no atiende no se puede volver a guardar: se deja fuera
  const linked = new Set((d.template_channels ?? []).map((c) => c.id));
  return d.steps.map((s) => ({ ...split(s.delay_minutes), mode: s.mode, text: s.fixed_text ?? '', automation: s.start_automation_id ?? '', files: s.files, templates: (s.templates ?? []).filter((t) => linked.has(t.channel_id)).map((t) => ({ channel_id: t.channel_id, template_id: t.template_id, params: t.params, ...(t.backup ? { backup: { template_id: t.backup.template_id, params: t.backup.params } } : {}) })) }));
};
const minutesOf = (d: Draft): number => Math.round(Number(d.amount) * UNIT_MIN[d.unit]);

/** Revisa lo que el servidor también revisa (la pantalla es solo ayuda). Devuelve el primer problema o `undefined`. */
function problem(steps: Draft[], channels: FollowUps['channels'], templateChannels: TemplateChannel[]): string | undefined {
  const acc = cumulative(steps);
  for (const [i, s] of steps.entries()) {
    const n = i + 1;
    const m = minutesOf(s);
    if (!Number.isFinite(m) || m < MIN_MINUTES || m > MAX_MINUTES) return `Paso ${n}: la espera debe ir de 5 minutos a 7 días.`;
    if (s.mode === 'fixed_text' && s.text.trim() === '') return `Paso ${n}: escribe el texto del mensaje o deja que lo escriba la IA.`;
    if (s.mode === 'none' && s.automation === '') return `Paso ${n}: elige la automatización que se iniciará o cambia a enviar un mensaje.`;
    for (const t of s.mode === 'none' ? [] : s.templates) {
      for (const choice of [t, ...(t.backup ? [t.backup] : [])]) {
        const found = templateChannels.find((c) => c.id === t.channel_id)?.templates.find((x) => x.id === choice.template_id);
        if (found && found.variables.some((v) => !(choice.params[v.id] ?? '').trim())) return `Paso ${n}: completa los datos de la plantilla «${found.name}».`;
      }
    }
    if (s.mode === 'fixed_text' && s.files.length > 0) {
      if (channels.ghl) return `Paso ${n}: ${GHL_NOTICE}`;
      if (channels.official && acc[i]! >= WINDOW_MINUTES) return `Paso ${n}: ${WINDOW_NOTICE}`;
    }
  }
  return undefined;
}

const CATEGORY_NAME: Record<string, string> = { marketing: 'marketing', utility: 'utilidad', authentication: 'autenticación', other: 'otra' };

/** Lo que se pone de entrada en un dato cuyo nombre ya dice qué es. */
const KNOWN_KEYS = new Set(['nombre', 'primer_nombre', 'mi_nombre', 'empresa', 'asesor', 'fecha_cita', 'hora_cita']);
const prefill = (key: string): string => (KNOWN_KEYS.has(key) ? `{{${key}}}` : '');

/** La plantilla de un paso para cuando ya pasaron las 24 h (ADR-94): una por conexión que la admita. */
function StepTemplates({ data, step, minutesUntil, number, onChange }: { data: FollowUps; step: Draft; minutesUntil: number; number: number; onChange: (templates: StepTemplate[]) => void }) {
  const [open, setOpen] = useState(false);
  const channels = data.template_channels ?? [];
  if (channels.length === 0) return null;
  const outside = minutesUntil >= WINDOW_MINUTES;
  if (!outside && !open && step.templates.length === 0) {
    return (
      <div>
        <Button className="!px-3 !py-1 !text-[12px]" aria-label={`Agregar plantilla al paso ${number}`} onClick={() => setOpen(true)}>Agregar plantilla por si pasan las 24 h</Button>
      </div>
    );
  }
  const missing = channels.filter((c) => !step.templates.some((t) => t.channel_id === c.id));
  const set = (channelId: string, next: StepTemplate | null): void => onChange([...step.templates.filter((t) => t.channel_id !== channelId), ...(next ? [next] : [])]);
  const saved = data.steps.flatMap((s) => s.templates ?? []); // por id, no por posición: al quitar un paso las posiciones se corren
  return (
    <section aria-label={`Plantilla del paso ${number}`} className="grid gap-2 rounded-lg border border-line p-2.5">
      <h4 className="text-[13px] font-bold">Si ya pasaron 24 horas</h4>
      <p className="text-[12px] text-muted">Dentro de las 24 h sale el mensaje de arriba. Después, WhatsApp solo admite una plantilla aprobada. Meta cobra cada plantilla de marketing.</p>
      {outside && missing.length > 0 ? <Alert kind="info">{`Este paso cae fuera de las 24 h de WhatsApp: sin plantilla no se enviará por ${missing.map((c) => c.name).join(', ')}.`}</Alert> : null}
      {channels.map((c) => {
        const chosen = step.templates.find((t) => t.channel_id === c.id);
        const template = c.templates.find((t) => t.id === chosen?.template_id);
        const backup = c.templates.find((t) => t.id === chosen?.backup?.template_id);
        const goneBackup = chosen?.backup && !backup ? (saved.find((t) => t.backup?.template_id === chosen.backup!.template_id)?.backup?.name ?? 'La alternativa elegida') : null;
        const gone = chosen && !template ? (saved.find((t) => t.template_id === chosen.template_id)?.name ?? 'La plantilla elegida') : null;
        return (
          <div key={c.id} className="grid gap-2">
            <Field label={`Plantilla para ${c.name}`} {...(c.templates.length === 0 ? { hint: 'No hay plantillas aprobadas sin archivo en esta conexión. Créalas en Configuración › Plantillas.' } : {})}>
              {(f) => (
                <select
                  {...f}
                  className={selectCls}
                  value={chosen?.template_id ?? ''}
                  onChange={(e) => {
                    const t = c.templates.find((x) => x.id === e.target.value);
                    const keep = chosen?.backup && t && chosen.backup.template_id !== t.id ? { backup: chosen.backup } : {};
                    set(c.id, t ? { channel_id: c.id, template_id: t.id, params: Object.fromEntries(t.variables.map((v) => [v.id, prefill(v.key)])), ...keep } : null);
                  }}
                >
                  <option value="">Ninguna</option>
                  {gone ? <option value={chosen!.template_id}>{`${gone} — ya no está disponible`}</option> : null}
                  {c.templates.map((t) => <option key={t.id} value={t.id}>{`${t.name} · ${t.language} · ${CATEGORY_NAME[t.category] ?? t.category}`}</option>)}
                </select>
              )}
            </Field>
            {gone ? <Alert>{`«${gone}» ya no se puede enviar: elige otra o quítala.`}</Alert> : null}
            {template ? (
              <>
                <p className="whitespace-pre-wrap rounded-lg bg-surface2 p-2 text-[12.5px]">{template.body_text}</p>
                {template.variables.map((v) => (
                  <Field key={v.id} label={`Dato {{${v.key}}} · ${c.name}`} hint={`Puedes usar ${data.variables.map((x) => `{{${x}}}`).join(', ')}.`}>
                    {(f) => <input {...f} className={inputCls} maxLength={500} value={chosen!.params[v.id] ?? ''} placeholder={v.example ?? ''} onChange={(e) => set(c.id, { ...chosen!, params: { ...chosen!.params, [v.id]: e.target.value } })} />}
                  </Field>
                ))}
              </>
            ) : null}
            {chosen && (c.templates.length > 1 || chosen.backup) ? (
              <Field label={`Plantilla alternativa para ${c.name}`} hint="Sale si la primera no se puede enviar: pausada, borrada o con un dato que falta.">
                {(f) => (
                  <select
                    {...f}
                    className={selectCls}
                    value={chosen.backup?.template_id ?? ''}
                    onChange={(e) => {
                      const t = c.templates.find((x) => x.id === e.target.value);
                      set(c.id, { ...chosen, backup: t ? { template_id: t.id, params: Object.fromEntries(t.variables.map((v) => [v.id, prefill(v.key)])) } : null });
                    }}
                  >
                    <option value="">Ninguna</option>
                    {goneBackup ? <option value={chosen.backup!.template_id}>{`${goneBackup} — ya no está disponible`}</option> : null}
                    {c.templates.filter((t) => t.id !== chosen.template_id).map((t) => <option key={t.id} value={t.id}>{`${t.name} · ${t.language} · ${CATEGORY_NAME[t.category] ?? t.category}`}</option>)}
                  </select>
                )}
              </Field>
            ) : null}
            {backup ? (
              <>
                <p className="whitespace-pre-wrap rounded-lg bg-surface2 p-2 text-[12.5px]">{backup.body_text}</p>
                {backup.variables.map((v) => (
                  <Field key={v.id} label={`Alternativa: dato {{${v.key}}} · ${c.name}`}>
                    {(f) => <input {...f} className={inputCls} maxLength={500} value={chosen!.backup!.params[v.id] ?? ''} placeholder={v.example ?? ''} onChange={(e) => set(c.id, { ...chosen!, backup: { ...chosen!.backup!, params: { ...chosen!.backup!.params, [v.id]: e.target.value } } })} />}
                  </Field>
                ))}
              </>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}

/** Resumen de los últimos 7 días: cuántos salieron, quedaron pendientes, se cancelaron u omitieron, y por qué. */
function Summary({ d }: { d: FollowUps }) {
  const s = d.summary;
  if (s.sent + s.skipped + s.cancelled + s.pending === 0) return <p className="text-[12.5px] text-muted">Aún no hay seguimientos en los últimos 7 días.</p>;
  const reasons = Object.entries(s.reasons).sort((a, b) => b[1] - a[1]);
  return (
    <section aria-label="Últimos 7 días" className="grid gap-1.5 rounded-xl bg-surface2 p-3 text-[12.5px]">
      <h3 className="text-[13px] font-bold">Últimos 7 días</h3>
      <p>{s.sent} enviados · {s.pending} pendientes · {s.cancelled} cancelados (ya no hacían falta) · {s.skipped} omitidos</p>
      {reasons.length > 0 ? <ul className="grid gap-0.5 text-muted">{reasons.map(([k, n]) => <li key={k}>{n} × {REASON_LABEL[k] ?? k}</li>)}</ul> : null}
    </section>
  );
}

/** Una fila de archivo: miniatura (imagen) o icono del tipo, nombre, tamaño, estado y la X para quitarlo. */
function FileRow({ agentId, file, onRemove, removing }: { agentId: string; file: FollowUpFile; onRemove: () => void; removing: boolean }) {
  const preview = useFollowUpFilePreview(agentId, file);
  return (
    <li className="flex items-center gap-2 rounded-lg border border-line bg-surface2 p-2">
      {file.kind === 'image' && preview.data ? (
        <img src={preview.data.url} alt={`Vista previa de ${file.filename}`} className="size-10 shrink-0 rounded-md object-cover" />
      ) : (
        <span aria-hidden="true" className="grid size-10 shrink-0 place-items-center rounded-md bg-surface text-[20px]">{KIND_ICON[file.kind]}</span>
      )}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-semibold" title={file.filename}>{file.filename}</span>
        <span className="block text-[12px] text-muted">
          {KIND_NAME[file.kind][0]!.toUpperCase()}{KIND_NAME[file.kind].slice(1)} · {sizeLabel(file.size_bytes)} ·{' '}
          {file.scan_status === 'clean' ? <span className="text-ok">Listo (revisado)</span> : <span className="text-warn">Listo (sin revisar: no hay antivirus)</span>}
        </span>
      </span>
      <button type="button" aria-label={`Quitar el archivo ${file.filename}`} title="Quitar archivo" disabled={removing} onClick={onRemove} className="grid size-11 shrink-0 place-items-center rounded-full text-[18px] text-muted hover:bg-surface hover:text-crit disabled:opacity-50">×</button>
    </li>
  );
}

/** Los archivos de un paso de texto fijo (v15): subir, ver y quitar, con los avisos de canal y de la ventana de 24 h. */
function StepFiles({ agentId, data, step, minutesUntil, number, onChange }: { agentId: string; data: FollowUps; step: Draft; minutesUntil: number; number: number; onChange: (files: FollowUpFile[]) => void }) {
  const upload = useUploadFollowUpFile(agentId, data.stage?.id ?? null);
  const remove = useRemoveFollowUpFile(agentId);
  const [error, setError] = useState<string>();
  const limits = data.files_storage.limits;
  const outside = data.channels.official && minutesUntil >= WINDOW_MINUTES;
  const blockedBy = data.channels.ghl ? GHL_NOTICE : !data.files_storage.available ? 'Todavía no hay almacenamiento de archivos configurado en este servidor.' : outside ? WINDOW_NOTICE : null;
  const full = step.files.length >= limits.max_per_step;
  const onPick = async (list: FileList | null): Promise<void> => {
    const file = list?.[0];
    if (!file) return;
    setError(undefined);
    try {
      const added = await upload.mutateAsync(file);
      onChange([...step.files, added]);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : friendlyError(e, 'No pudimos subir el archivo.'));
    }
  };
  const drop = async (f: FollowUpFile): Promise<void> => {
    setError(undefined);
    try {
      await remove.mutateAsync(f.id);
      onChange(step.files.filter((x) => x.id !== f.id));
    } catch (e) {
      setError(friendlyError(e, 'No pudimos quitar el archivo.'));
    }
  };
  const plan = dryRun(step.text, step.files);
  return (
    <section aria-label={`Archivos del paso ${number}`} className="grid gap-2">
      <h4 className="text-[13px] font-bold">Archivos de este paso</h4>
      {step.files.length > 0 ? <ul aria-label={`Archivos adjuntos del paso ${number}`} className="grid gap-1.5">{step.files.map((f) => <FileRow key={f.id} agentId={agentId} file={f} removing={remove.isPending} onRemove={() => void drop(f)} />)}</ul> : null}
      {plan.length > 0 ? (
        <div className="rounded-lg bg-surface2 p-2 text-[12px] text-muted">
          <b className="font-semibold text-fg">Se enviará, en este orden:</b>
          <ol className="ml-4 list-decimal">{plan.map((l, i) => <li key={i}>{l}</li>)}</ol>
        </div>
      ) : null}
      {blockedBy ? <Alert kind="info">{blockedBy}</Alert> : null}
      <label className={`inline-flex w-fit items-center ${blockedBy || full ? 'pointer-events-none opacity-50' : 'cursor-pointer'}`}>
        <span className="inline-flex min-h-11 items-center rounded-[10px] border border-line bg-surface px-3.5 text-[13px] font-semibold hover:bg-surface2">{upload.isPending ? 'Subiendo…' : 'Adjuntar archivo'}</span>
        <input type="file" className="sr-only" aria-label={`Adjuntar archivo al paso ${number}`} disabled={Boolean(blockedBy) || full || upload.isPending} onChange={(e) => { void onPick(e.target.files); e.target.value = ''; }} />
      </label>
      <p className="text-[12px] text-muted">
        Hasta {limits.max_per_step} archivos por paso: imágenes (JPG, PNG) de hasta {limits.max_mb.image} MB, videos de hasta {limits.max_mb.video} MB, audios de hasta {limits.max_mb.audio} MB y documentos (PDF, Word, Excel, PowerPoint, texto) de hasta {limits.max_mb.document} MB.
        {full ? ' Este paso ya tiene el máximo.' : ''}
      </p>
      {error ? <Alert>{error}</Alert> : null}
    </section>
  );
}

function Editor({ agentId, data }: { agentId: string; data: FollowUps }) {
  const stage = data.stage ?? null;
  const save = useSaveFollowUps(agentId, stage?.id ?? null);
  const [attended, setAttended] = useState(data.include_attended === true);
  const [enabled, setEnabled] = useState(data.enabled);
  const [manualOnly, setManualOnly] = useState(data.auto_start === false);
  const [steps, setSteps] = useState<Draft[]>(fromServer(data));
  const [error, setError] = useState<string>();
  const [ok, setOk] = useState(false);
  const patch = (i: number, p: Partial<Draft>): void => { setOk(false); setSteps((cur) => cur.map((s, j) => (j === i ? { ...s, ...p } : s))); };
  const add = (): void => { setOk(false); setSteps((cur) => [...cur, { amount: cur.length === 0 ? '30' : '1', unit: cur.length === 0 ? 'minutes' : 'days', mode: 'ai', text: '', automation: '', files: [], templates: [] }]); };
  const remove = (i: number): void => { setOk(false); setSteps((cur) => cur.filter((_, j) => j !== i)); };
  const submit = async (): Promise<void> => {
    setOk(false);
    const bad = enabled ? problem(steps, data.channels, data.template_channels ?? []) : undefined;
    if (bad) { setError(bad); return; }
    setError(undefined);
    try {
      await save.mutateAsync({
        enabled,
        ...(stage ? { include_attended: attended } : { auto_start: !manualOnly }),
        steps: steps.map((s) => ({ delay_minutes: minutesOf(s), mode: s.mode, fixed_text: s.mode === 'fixed_text' ? s.text.trim() : null, start_automation_id: s.automation || null, ...(s.mode === 'fixed_text' && s.files.length > 0 ? { file_ids: s.files.map((f) => f.id) } : {}), ...(s.mode !== 'none' && s.templates.length > 0 ? { templates: s.templates } : {}) })),
      });
      setOk(true);
    } catch (e) {
      setError(friendlyDetailError(e, 'No pudimos guardar los seguimientos.'));
    }
  };
  return (
    <div className="grid gap-4">
      <p className="text-[13px] text-muted">
        {stage
          ? `Cuando una oportunidad entra en «${stage.name}», el agente puede escribirle solo. Se cancela en cuanto el cliente escribe, una persona interviene o la oportunidad sale de la etapa; respeta el horario del departamento y las 24 horas de WhatsApp (pasadas, solo puede salir una plantilla aprobada).`
          : 'Cuando el agente contesta y el cliente deja de responder, puede retomar la conversación solo. Se cancela en cuanto el cliente escribe, una persona interviene o se pausa al agente; respeta el horario del departamento y las 24 horas de WhatsApp (pasadas, solo puede salir una plantilla aprobada).'}
      </p>
      <label className="flex items-start gap-2 text-[13.5px] font-semibold">
        <input type="checkbox" role="switch" checked={enabled} onChange={(e) => { setOk(false); setEnabled(e.target.checked); }} className="mt-1" />
        <span>{stage ? 'Activar el seguimiento de esta etapa' : 'Activar los seguimientos de este agente'}<span className="block text-[12.5px] font-normal text-muted">{stage ? `Escenario: «La oportunidad entra en ${stage.name}». Los mensajes escritos por la IA gastan créditos.` : 'Escenario: «El contacto dejó de responder». Los mensajes escritos por la IA gastan créditos.'}</span></span>
      </label>
      {enabled && stage ? (
        <label className="ml-6 flex items-start gap-2 text-[13.5px] font-semibold">
          <input type="checkbox" checked={attended} onChange={(e) => { setOk(false); setAttended(e.target.checked); }} className="mt-1" />
          <span>También en chats que atiende un asesor<span className="block text-[12.5px] font-normal text-muted">Apagado, solo sale en chats que lleva la IA o que nadie ha aceptado. Encendido, el agente puede escribir en el chat de un asesor, salvo que el asesor escriba antes.</span></span>
        </label>
      ) : null}
      {enabled && !stage ? (
        <label className="ml-6 flex items-start gap-2 text-[13.5px] font-semibold">
          <input type="checkbox" checked={manualOnly} onChange={(e) => { setOk(false); setManualOnly(e.target.checked); }} className="mt-1" />
          <span>Solo a mano<span className="block text-[12.5px] font-normal text-muted">El agente no empieza seguimientos solo: los activa una persona desde el chat. Los que ya están en curso continúan.</span></span>
        </label>
      ) : null}
      <ol aria-label="Pasos del seguimiento" className="grid gap-3">
        {steps.map((s, i) => (
          <li key={i} className="grid gap-2 rounded-xl border border-line p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-[13.5px] font-bold">Paso {i + 1}</h3>
              <Button className="!px-3 !py-1 !text-[12px]" aria-label={`Quitar el paso ${i + 1}`} onClick={() => remove(i)}>Quitar</Button>
            </div>
            <div className="grid grid-cols-[1fr_1fr] items-end gap-2">
              <Field label={i === 0 ? (stage ? 'Esperar desde que entra en la etapa' : 'Esperar tras la respuesta del agente') : 'Esperar tras el paso anterior'}>
                {(f) => <input {...f} type="number" min={1} inputMode="numeric" className={inputCls} value={s.amount} onChange={(e) => patch(i, { amount: e.target.value })} />}
              </Field>
              <Field label="Unidad">
                {(f) => <select {...f} className={selectCls} value={s.unit} onChange={(e) => patch(i, { unit: e.target.value as Unit })}>{(Object.keys(UNIT_LABEL) as Unit[]).map((u) => <option key={u} value={u}>{UNIT_LABEL[u]}</option>)}</select>}
              </Field>
            </div>
            <Field label="Qué hace">
              {(f) => (
                <select {...f} className={selectCls} value={s.mode} onChange={(e) => patch(i, { mode: e.target.value as FollowUpMode, ...(e.target.value !== 'fixed_text' ? { files: [] } : {}), ...(e.target.value === 'none' ? { templates: [] } : {}) })}>
                  <option value="ai">La IA escribe el mensaje</option>
                  <option value="fixed_text">Enviar un texto fijo</option>
                  <option value="none">Solo iniciar una automatización</option>
                </select>
              )}
            </Field>
            {s.mode === 'fixed_text' ? (
              <Field label="Texto del mensaje" hint={`Puedes usar ${data.variables.map((v) => `{{${v}}}`).join(', ')}. Hasta ${MAX_TEXT} caracteres.`}>
                {(f) => <textarea {...f} className={areaCls} maxLength={MAX_TEXT} value={s.text} onChange={(e) => patch(i, { text: e.target.value })} />}
              </Field>
            ) : null}
            {s.mode === 'fixed_text' ? <StepFiles agentId={agentId} data={data} step={s} minutesUntil={cumulative(steps)[i]!} number={i + 1} onChange={(files) => patch(i, { files })} /> : null}
            {s.mode !== 'none' ? <StepTemplates data={data} step={s} minutesUntil={cumulative(steps)[i]!} number={i + 1} onChange={(templates) => patch(i, { templates })} /> : null}
            <Field label={s.mode === 'none' ? 'Automatización que se inicia' : 'Además, iniciar una automatización (opcional)'}>
              {(f) => (
                <select {...f} className={selectCls} value={s.automation} onChange={(e) => patch(i, { automation: e.target.value })}>
                  <option value="">{s.mode === 'none' ? 'Elige una…' : 'Ninguna'}</option>
                  {data.automations.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              )}
            </Field>
          </li>
        ))}
      </ol>
      {steps.length === 0 ? <p className="text-[12.5px] text-muted">Aún no hay pasos. Agrega el primero.</p> : null}
      <div>
        <Button disabled={steps.length >= MAX_STEPS} onClick={add}>Agregar paso</Button>
        {steps.length >= MAX_STEPS ? <span className="ml-2 text-[12px] text-muted">Máximo {MAX_STEPS} pasos.</span> : null}
      </div>
      {data.files_storage.files > 0 ? <p className="text-[12.5px] text-muted">Archivos de los seguimientos de este agente: {data.files_storage.files} · {sizeLabel(data.files_storage.bytes)}.</p> : null}
      <Summary d={data} />
      {error ? <Alert>{error}</Alert> : ok ? <Alert kind="ok">Cambios guardados.</Alert> : null}
      <div><Button variant="primary" loading={save.isPending} onClick={() => void submit()}>Guardar</Button></div>
    </div>
  );
}

/** Qué secuencia se está editando: la general o la de una etapa del pipeline (ADR-99). Sin etapas que ofrecer, no aparece. */
function ScenarioPicker({ agentId, value, onChange }: { agentId: string; value: string | null; onChange: (stageId: string | null) => void }) {
  const q = useFollowUpStages(agentId);
  const stages = Array.isArray(q.data) ? q.data : [];
  if (stages.length === 0) return null;
  const pipelines = [...new Set(stages.map((s) => s.pipeline_name))];
  return (
    <Field label="Cuándo escribe el agente" hint="Cambiar de opción sin guardar descarta lo que hayas editado.">
      {(f) => (
        <select {...f} className={selectCls} value={value ?? ''} onChange={(e) => onChange(e.target.value || null)}>
          <option value="">El contacto dejó de responder</option>
          {pipelines.map((p) => (
            <optgroup key={p} label={`Al entrar en una etapa · ${p}`}>
              {stages.filter((s) => s.pipeline_name === p).map((s) => (
                <option key={s.stage_id} value={s.stage_id}>{s.rule ? `${s.stage_name} — ${s.rule.enabled ? 'activo' : 'apagado'} (${s.rule.steps})` : s.stage_name}</option>
              ))}
            </optgroup>
          ))}
        </select>
      )}
    </Field>
  );
}

/** Pestaña «Seguimiento» del agente (v11 S5, ADR-68): la secuencia de mensajes cuando el contacto deja de responder o cuando su oportunidad entra en una etapa (ADR-99). */
export function FollowUpTab({ agentId }: { agentId: string }) {
  const [stageId, setStageId] = useState<string | null>(null);
  const q = useFollowUps(agentId, stageId);
  return (
    <div className="grid gap-4">
      <ScenarioPicker agentId={agentId} value={stageId} onChange={setStageId} />
      {q.isLoading ? <Spinner label="Cargando los seguimientos" /> : q.isError || !q.data ? <Alert>{friendlyError(q.error, 'No pudimos cargar los seguimientos.')}</Alert> : <Editor key={stageId ?? 'general'} agentId={agentId} data={q.data} />}
    </div>
  );
}
