import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { friendlyError } from '../../lib/errors';
import { Alert, Button, Spinner } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { PAGE_TITLE } from '../../ui/PageHeader';
import { Pill } from '../../ui/Pill';
import { SamplePill } from '../../ui/SamplePill';
import { useCustomFields } from '../custom-fields/useCustomFields';
import { useTypeList } from '../appointments/useAgendas';
import { AgendaStep } from './AgendaStep';
import { DesignStep } from './DesignStep';
import { DestinationStep } from './DestinationStep';
import { FieldsStep } from './FieldsStep';
import { FollowUpStep } from './FollowUpStep';
import { changesOf, draftOf, HEX, isDirty, previewOf, problemOf, STEPS, type Draft, type StepKey } from './formDraft';
import { FormPreview } from './FormPreview';
import { STATUS_KIND, STATUS_LABEL } from './parts';
import { PublishStep } from './PublishStep';
import { reason } from './reason';
import { SubmissionsPanel } from './SubmissionsPanel';
import { useFollowUpTemplates, useForm, useFormMutations, useFormOptions, type FormDetail } from './useForms';

type Note = { kind: 'ok' | 'error'; text: string } | null;

/** Editor de un formulario ya cargado: a la izquierda los pasos, a la derecha el teléfono con lo que verá el cliente. */
function Editor({ form }: { form: FormDetail }) {
  const navigate = useNavigate();
  const m = useFormMutations();
  const options = useFormOptions().data;
  const custom = useCustomFields().data?.items ?? [];
  const [base, setBase] = useState<Draft>(() => draftOf(form));
  const [d, setD] = useState<Draft>(base);
  const [step, setStep] = useState<StepKey>('fields');
  const [view, setView] = useState<'edit' | 'preview' | 'submissions'>('edit');
  const [note, setNote] = useState<Note>(null);
  const [busy, setBusy] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [color, setColor] = useState(d.design.button_color);
  const official = options?.channels.find((c) => c.id === d.follow_channel)?.kind === 'official';
  const templates = useFollowUpTemplates(official ? d.follow_channel : '').data?.items ?? null;
  const booksOfficial = d.booking && options?.channels.find((c) => c.id === d.booking_channel)?.kind === 'official';
  const bookTemplates = useFollowUpTemplates(booksOfficial ? d.booking_channel : '').data?.items ?? null;
  const types = useTypeList(false);
  const type = types.data?.items.find((t) => t.id === d.booking_type);
  const previewBooking = type ? { type_name: type.name, duration_minutes: type.duration_minutes, timezone: options?.timezone ?? 'UTC', modality: type.modality, video: type.modality === 'video', place: type.modality === 'video' ? null : type.location } : null;
  const dirty = isDirty(base, d);

  // Una versión más nueva del servidor (otra pestaña, otra persona) reemplaza lo que se ve solo si aquí no hay nada a medias
  const [seen, setSeen] = useState(form);
  if (form !== seen) {
    setSeen(form);
    const fresh = draftOf(form);
    if (!dirty && !busy && isDirty(base, fresh)) {
      setBase(fresh);
      setD(fresh);
      setColor(fresh.design.button_color);
    }
  }

  const edit = (patch: Partial<Draft>): void => {
    setNote(null);
    setD((cur) => ({ ...cur, ...patch }));
    const c = patch.design?.button_color.toLowerCase();
    if (c && HEX.test(c)) setColor(c);
  };

  // Recargar o cerrar la pestaña con cambios sin guardar pide confirmación al navegador
  useEffect(() => {
    if (!dirty) return;
    const stop = (e: BeforeUnloadEvent): void => e.preventDefault();
    window.addEventListener('beforeunload', stop);
    return () => window.removeEventListener('beforeunload', stop);
  }, [dirty]);

  const fail = (at: StepKey | null, text: string): false => {
    if (at) setStep(at);
    setView('edit');
    setNote({ kind: 'error', text });
    return false;
  };

  /** Guarda lo que cambió; true si quedó todo guardado. Los campos y el resto son dos peticiones: si falla la segunda, lo primero ya quedó y solo se reintenta lo que falta. */
  const save = async (): Promise<boolean> => {
    const problem = problemOf(d, templates?.find((t) => t.id === d.follow_template)?.variables ?? null, { official: booksOfficial === true, variables: bookTemplates?.find((t) => t.id === d.booking_template)?.variables ?? null });
    if (problem) return fail(problem.step, problem.message);
    const c = changesOf(base, d);
    try {
      let next = d;
      if (c.fields) {
        const { fields } = await m.setFields.mutateAsync({ id: form.id, fields: c.fields });
        // Los campos nuevos reciben su clave del servidor; se anota sin tocar lo que la persona haya seguido escribiendo
        const keys = new Map(d.fields.map((f, i) => [f.uid, fields[i]?.key]));
        const keyed = (x: Draft): Draft => ({ ...x, fields: x.fields.map((f) => { const key = f.key ?? keys.get(f.uid); return key ? { ...f, key } : f; }) });
        next = keyed(d);
        setBase({ ...base, fields: next.fields });
        setD(keyed);
      }
      if (c.patch) await m.update.mutateAsync({ id: form.id, patch: c.patch });
      setBase(next);
      return true;
    } catch (e) {
      return fail(null, reason(e, 'No pudimos guardar los cambios.'));
    }
  };
  const run = async (work: () => Promise<string | null>, fallback: string): Promise<void> => {
    setBusy(true);
    setNote(null);
    try {
      const done = await work();
      if (done) setNote({ kind: 'ok', text: done });
    } catch (e) {
      fail(null, reason(e, fallback));
    } finally {
      setBusy(false);
    }
  };
  const onSave = (): void => void run(async () => ((await save()) ? 'Cambios guardados.' : null), 'No pudimos guardar los cambios.');
  const onPublish = (): void => void run(async () => {
    if (dirty && !(await save())) return null;
    await m.publish.mutateAsync(form.id);
    setView('edit');
    setStep('publish');
    return 'Formulario publicado. Ya puedes compartir su enlace.';
  }, 'No pudimos publicar el formulario.');
  const onPause = (): void => void run(async () => { await m.pause.mutateAsync(form.id); return 'Formulario pausado: ya no recibe envíos.'; }, 'No pudimos pausar el formulario.');
  const onDelete = (): void => void run(async () => { await m.remove.mutateAsync(form.id); navigate('/forms'); return null; }, 'No pudimos borrar el formulario.');

  const tabs = useRef<HTMLDivElement>(null);
  const go = (i: number, focus = false): void => {
    const s = STEPS[(i + STEPS.length) % STEPS.length]!;
    setStep(s[0]);
    if (focus) tabs.current?.querySelector<HTMLElement>(`#step-${s[0]}`)?.focus();
  };
  const index = STEPS.findIndex(([k]) => k === step);

  return (
    <div className="grid min-w-0 gap-4">
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <button type="button" aria-label="Volver a Formularios" onClick={() => (dirty ? setLeaving(true) : navigate('/forms'))} className="grid size-11 place-items-center rounded-xl border border-line bg-surface text-muted hover:text-fg md:size-9"><Icon name="back" size={18} /></button>
        <div className="min-w-0 flex-1">
          <h1 className={`${PAGE_TITLE} truncate`}>{d.name.trim() || 'Formulario'}</h1>
          <p className="flex flex-wrap items-center gap-2 text-[12.5px] text-muted"><SamplePill show={form.is_sample} /><Pill kind={STATUS_KIND[form.status]}>{STATUS_LABEL[form.status]}</Pill>{dirty ? 'Cambios sin guardar' : 'Todo guardado'}</p>
        </div>
        <div className="flex flex-wrap gap-2 max-md:w-full max-md:[&>button]:flex-1">
          <Button aria-pressed={view === 'submissions'} className="!py-2.5" onClick={() => setView(view === 'submissions' ? 'edit' : 'submissions')}>{view === 'submissions' ? 'Volver al editor' : `Envíos (${form.submissions})`}</Button>
          <Button className="!py-2.5" disabled={!dirty} loading={busy} onClick={onSave}>Guardar cambios</Button>
          {form.status === 'published' ? null : <Button variant="primary" className="!py-2.5" disabled={busy} onClick={onPublish}>Publicar</Button>}
        </div>
      </header>
      {leaving ? (
        <div role="alertdialog" aria-label="Cambios sin guardar" className="flex flex-wrap items-center gap-2 rounded-xl bg-warn-soft px-3 py-2.5 text-[13px]">
          <span className="flex-1 font-medium text-warn">Tienes cambios sin guardar. Si sales, se pierden.</span>
          <Button className="!py-2" onClick={() => setLeaving(false)}>Seguir editando</Button>
          <Button variant="danger" className="!py-2" onClick={() => navigate('/forms')}>Salir sin guardar</Button>
        </div>
      ) : null}
      {note ? <Alert kind={note.kind}>{note.text}</Alert> : null}
      {form.status === 'published' && dirty ? <p className="text-[12.5px] text-muted">El formulario está publicado: lo que guardes se ve de inmediato en tu enlace y en tu página.</p> : null}

      {view === 'submissions' ? <SubmissionsPanel form={form} /> : (
        <>
          <div role="group" aria-label="Qué ver" className="grid grid-cols-2 gap-1 rounded-xl bg-surface2 p-1 lg:hidden">
            {([['edit', 'Editar'], ['preview', 'Vista previa']] as const).map(([k, text]) => <button key={k} type="button" aria-pressed={view === k} onClick={() => setView(k)} className={`min-h-11 rounded-lg text-[13px] font-semibold ${view === k ? 'bg-surface text-fg shadow-sm' : 'text-muted'}`}>{text}</button>)}
          </div>
          <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_340px]">
            <div className={`grid min-w-0 items-start gap-4 xl:grid-cols-[172px_minmax(0,1fr)] ${view === 'preview' ? 'max-lg:hidden' : ''}`}>
              <div ref={tabs} role="tablist" aria-label="Pasos del formulario" onKeyDown={(e) => {
                const by = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0;
                if (by === 0) return;
                e.preventDefault();
                go(index + by, true);
              }} className="flex min-w-0 gap-1 overflow-x-auto pb-1 xl:sticky xl:top-0 xl:flex-col xl:overflow-visible xl:pb-0">
                {STEPS.map(([k, text], i) => (
                  <button key={k} id={`step-${k}`} type="button" role="tab" aria-selected={step === k} aria-controls="step-panel" tabIndex={step === k ? 0 : -1} onClick={() => go(i)} className={`flex min-h-11 shrink-0 items-center gap-2 rounded-xl px-3 text-left text-[13px] font-semibold ${step === k ? 'bg-accent-soft text-accent' : 'text-muted hover:bg-surface2 hover:text-fg'}`}>
                    <span aria-hidden="true" className={`grid size-6 shrink-0 place-items-center rounded-full text-[12px] ${step === k ? 'bg-accent text-accent-ink' : 'bg-surface2 text-muted'}`}>{i + 1}</span>{text}
                  </button>
                ))}
              </div>
              <div id="step-panel" role="tabpanel" aria-labelledby={`step-${step}`} className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-5 rounded-2xl border border-line bg-surface p-4">
                {step === 'fields' ? <FieldsStep d={d} edit={edit} custom={custom} /> : null}
                {step === 'destination' ? <DestinationStep d={d} edit={edit} options={options} /> : null}
                {step === 'agenda' ? <AgendaStep d={d} edit={edit} options={options} types={types} templates={bookTemplates ?? []} onFields={() => setStep('fields')} /> : null}
                {step === 'follow' ? <FollowUpStep d={d} edit={edit} options={options} templates={templates ?? []} /> : null}
                {step === 'design' ? <DesignStep d={d} edit={edit} /> : null}
                {step === 'publish' ? <PublishStep form={form} d={d} edit={edit} busy={busy} onPublish={onPublish} onPause={onPause} onDelete={onDelete} /> : null}
                <div className="flex justify-between gap-2 border-t border-line pt-3">
                  <Button className="!py-2.5" disabled={index === 0} onClick={() => go(index - 1)}>Anterior</Button>
                  {index < STEPS.length - 1 ? <Button className="!py-2.5" onClick={() => go(index + 1)}>Siguiente: {STEPS[index + 1]![1]}</Button> : null}
                </div>
              </div>
            </div>
            <div className={`min-w-0 lg:sticky lg:top-0 ${view === 'preview' ? '' : 'max-lg:hidden'}`}><FormPreview form={previewOf(d, color, previewBooking, step)} /></div>
          </div>
        </>
      )}
    </div>
  );
}

/** Creador de formularios (ADR-98): `/forms/:id`, con los pasos a la izquierda y la vista previa en vivo a la derecha. */
export function FormEditorPage() {
  const { id = '' } = useParams();
  const q = useForm(id);
  if (q.isLoading) return <Spinner label="Cargando formulario" />;
  if (!q.data) return <Alert>{friendlyError(q.error, 'No pudimos cargar el formulario.')}</Alert>;
  return <Editor key={id} form={q.data} />;
}
