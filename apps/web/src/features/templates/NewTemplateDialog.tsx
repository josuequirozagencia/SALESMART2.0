import { useRef, useState } from 'react';
import { ApiError } from '../../lib/api';
import { friendlyError } from '../../lib/errors';
import type { NewTemplateInput, Template } from '../../lib/types';
import { Alert, Button, Field, Input } from '../../ui/controls';
import { Modal } from '../../ui/Modal';
import { fillTemplate, LANGUAGE_OPTIONS, nameFrom, variableNumbers } from './templateFormat';
import { useCreateTemplate } from './useTemplates';

const CONTROL = 'w-full rounded-[11px] border border-line-strong bg-surface px-3 py-[11px] text-[14px] font-normal text-fg aria-[invalid=true]:border-crit';
const SMALL = '!px-3 !py-1.5 !text-[12.5px] max-md:!min-h-[44px]';

type ButtonKind = NewTemplateInput['buttons'][number]['type'];
interface DraftButton { type: ButtonKind; text: string; value: string }

const BUTTON_LABEL: Record<ButtonKind, string> = { quick_reply: 'Respuesta rápida', url: 'Abrir un enlace', phone: 'Llamar', request_contact: 'Compartir contacto (pedir el teléfono)' };
/** El texto del botón oficial «Compartir contacto»: lo fija WhatsApp, no se puede cambiar. */
const CONTACT_BUTTON_TEXT = 'Compartir contacto';
const shownText = (b: DraftButton): string => (b.type === 'request_contact' ? CONTACT_BUTTON_TEXT : b.text.trim());

/**
 * El formulario de una plantilla nueva (82.4a, ADR-82): encabezado, mensaje con variables y sus ejemplos, pie y hasta tres botones, con la vista previa de lo que
 * Meta va a revisar. Las reglas las exige el servidor y cada error se muestra en su campo.
 */
export function NewTemplateDialog({ channelId, channelName, onClose, onCreated }: { channelId: string; channelName: string; onClose: () => void; onCreated: (t: Template) => void }) {
  const create = useCreateTemplate(channelId);
  const [name, setName] = useState('');
  const [language, setLanguage] = useState<string>('es');
  const [category, setCategory] = useState<'utility' | 'marketing'>('utility');
  const [header, setHeader] = useState('');
  const [headerExample, setHeaderExample] = useState('');
  const [body, setBody] = useState('');
  const [examples, setExamples] = useState<Record<number, string>>({});
  const [footer, setFooter] = useState('');
  const [buttons, setButtons] = useState<DraftButton[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string>();
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  const numbers = variableNumbers(body);
  const headerHasVariable = variableNumbers(header).length > 0;
  // Las respuestas rápidas van primero (Meta no las admite intercaladas): se envían en ese orden para que cada error caiga en su botón
  const ordered = [...buttons.keys()].sort((a, b) => Number(buttons[a]!.type !== 'quick_reply') - Number(buttons[b]!.type !== 'quick_reply'));

  function addVariable() {
    const el = bodyRef.current;
    const at = el ? el.selectionStart : body.length;
    const mark = `{{${(numbers.at(-1) ?? 0) + 1}}}`;
    setBody(body.slice(0, at) + mark + body.slice(at));
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(at + mark.length, at + mark.length);
    });
  }

  const setButton = (i: number, patch: Partial<DraftButton>) => setButtons((cur) => cur.map((b, j) => (j === i ? { ...b, ...patch } : b)));

  function submit() {
    setError(undefined);
    setErrors({});
    const input: NewTemplateInput = {
      name: name.replace(/_+$/, ''),
      language,
      category,
      header: header.trim() === '' ? null : { text: header.trim(), ...(headerHasVariable ? { example: headerExample.trim() } : {}) },
      body: { text: body, examples: numbers.map((n) => (examples[n] ?? '').trim()) },
      footer: footer.trim() === '' ? null : footer.trim(),
      buttons: ordered.map((i) => buttons[i]!).map((b) => ({ type: b.type, text: b.type === 'request_contact' ? CONTACT_BUTTON_TEXT : b.text.trim(), ...(b.type === 'url' ? { url: b.value.trim() } : b.type === 'phone' ? { phone: b.value.trim() } : {}) })),
    };
    create.mutate(input, {
      onSuccess: onCreated,
      onError: (e) => {
        if (e instanceof ApiError && e.code === 'invalid_template' && e.details.length > 0) {
          setErrors(Object.fromEntries(e.details.map((d) => [d.path, d.message])));
          setError('Revisa los campos marcados.');
          return;
        }
        setError(friendlyError(e, 'No pudimos crear la plantilla.'));
      },
    });
  }

  const buttonError = (i: number, field: string): string | undefined => errors[`buttons.${ordered.indexOf(i)}.${field}`];
  const exampleValues = Object.fromEntries(numbers.map((n) => [String(n), examples[n] ?? '']));

  return (
    <Modal title={`Nueva plantilla en ${channelName}`} onClose={onClose} wide>
      <p className="text-[13px] text-muted">Meta revisa cada plantilla antes de dejarla usar. Normalmente responde en minutos; a veces tarda hasta un día.</p>
      <Field label="Nombre" required error={errors['name']} hint="Solo minúsculas, números y guion bajo. El cliente no lo ve.">
        {(p) => <Input {...p} value={name} maxLength={512} autoComplete="off" placeholder="recordatorio_cita" onChange={(e) => setName(nameFrom(e.target.value))} />}
      </Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Categoría" hint={category === 'utility' ? 'Avisos sobre algo que el cliente pidió: una cita, un pedido, un pago.' : 'Promociones e invitaciones. El cliente debe haberlas aceptado.'}>
          {(p) => (
            <select {...p} className={CONTROL} value={category} onChange={(e) => setCategory(e.target.value as 'utility' | 'marketing')}>
              <option value="utility">Utilidad</option>
              <option value="marketing">Marketing</option>
            </select>
          )}
        </Field>
        <Field label="Idioma" error={errors['language']}>
          {(p) => (
            <select {...p} className={CONTROL} value={language} onChange={(e) => setLanguage(e.target.value)}>
              {LANGUAGE_OPTIONS.map(([code, label]) => <option key={code} value={code}>{label}</option>)}
            </select>
          )}
        </Field>
      </div>
      <Field label="Encabezado (opcional)" error={errors['header.text']} hint="Una línea en negrita. Admite una sola variable: {{1}}.">
        {(p) => <Input {...p} value={header} maxLength={60} autoComplete="off" onChange={(e) => setHeader(e.target.value.replace(/[\n\r\t]/g, ' '))} />}
      </Field>
      {headerHasVariable ? (
        <Field label="Ejemplo de la variable del encabezado" required error={errors['header.example']}>
          {(p) => <Input {...p} value={headerExample} maxLength={200} autoComplete="off" onChange={(e) => setHeaderExample(e.target.value)} />}
        </Field>
      ) : null}
      <Field label="Mensaje" required error={errors['body.text']} hint={`${body.length} de 1024 caracteres. Una variable es un dato que cambia en cada envío (el nombre, la fecha).`}>
        {(p) => <textarea {...p} ref={bodyRef} className={`${CONTROL} min-h-28 resize-y`} value={body} maxLength={1024} onChange={(e) => setBody(e.target.value)} />}
      </Field>
      <div><Button className={SMALL} onClick={addVariable}>Agregar variable</Button></div>
      {numbers.map((n, i) => (
        <Field key={n} label={`Ejemplo de la variable {{${n}}}`} required error={errors[`body.examples.${i}`]} {...(i === 0 ? { hint: 'Meta lo exige para revisar. Escribe un dato inventado, no el de un cliente.' } : {})}>
          {(p) => <Input {...p} value={examples[n] ?? ''} maxLength={200} autoComplete="off" onChange={(e) => setExamples((cur) => ({ ...cur, [n]: e.target.value }))} />}
        </Field>
      ))}
      <Field label="Pie (opcional)" error={errors['footer']} hint="Texto pequeño al final, sin variables.">
        {(p) => <Input {...p} value={footer} maxLength={60} autoComplete="off" onChange={(e) => setFooter(e.target.value.replace(/[\n\r\t]/g, ' '))} />}
      </Field>
      <fieldset className="grid min-w-0 gap-2">
        <legend className="mb-1 text-[12.5px] font-semibold">Botones (opcional, hasta 3)</legend>
        {errors['buttons'] ? <span role="alert" className="text-[12px] font-medium text-crit">{errors['buttons']}</span> : null}
        {buttons.map((b, i) => (
          <div key={i} role="group" aria-label={`Botón ${i + 1}`} className="grid gap-2 rounded-xl border border-line p-2.5">
            <div className="grid gap-2 sm:grid-cols-2">
              <Field label="Tipo" error={buttonError(i, 'type')}>
                {(p) => (
                  <select {...p} className={CONTROL} value={b.type} onChange={(e) => setButton(i, { type: e.target.value as ButtonKind, value: '' })}>
                    {(Object.keys(BUTTON_LABEL) as ButtonKind[]).map((k) => <option key={k} value={k}>{BUTTON_LABEL[k]}</option>)}
                  </select>
                )}
              </Field>
              {b.type === 'request_contact' ? (
                <Field label="Texto del botón" hint="Lo fija WhatsApp: no se puede cambiar.">
                  {(p) => <Input {...p} value={CONTACT_BUTTON_TEXT} readOnly />}
                </Field>
              ) : (
                <Field label="Texto del botón" error={buttonError(i, 'text')}>
                  {(p) => <Input {...p} value={b.text} maxLength={25} autoComplete="off" onChange={(e) => setButton(i, { text: e.target.value })} />}
                </Field>
              )}
            </div>
            {b.type === 'url' ? (
              <Field label="Dirección" error={buttonError(i, 'url')} hint="Completa, empezando por https://">
                {(p) => <Input {...p} type="url" value={b.value} autoComplete="off" onChange={(e) => setButton(i, { value: e.target.value })} />}
              </Field>
            ) : null}
            {b.type === 'request_contact' ? <span className="text-[12px] text-muted">Al tocarlo, la persona comparte su número de teléfono con tu empresa. Solo puede haber uno por plantilla.</span> : null}
            {b.type === 'phone' ? (
              <Field label="Teléfono" error={buttonError(i, 'phone')} hint="Con el código del país, por ejemplo +593987654321">
                {(p) => <Input {...p} type="tel" value={b.value} autoComplete="off" onChange={(e) => setButton(i, { value: e.target.value })} />}
              </Field>
            ) : null}
            <div><Button className={SMALL} aria-label={`Quitar el botón ${i + 1}`} onClick={() => setButtons((cur) => cur.filter((_, j) => j !== i))}>Quitar</Button></div>
          </div>
        ))}
        {buttons.length < 3 ? <div><Button className={SMALL} onClick={() => setButtons((cur) => [...cur, { type: 'quick_reply', text: '', value: '' }])}>Agregar botón</Button></div> : null}
      </fieldset>
      <div role="group" aria-label="Vista previa" className="grid min-w-0 gap-1.5 rounded-xl bg-accent-soft p-3 text-[13.5px]">
        <span className="text-[12px] font-semibold text-muted">Así lo verá el cliente (con los ejemplos)</span>
        {header.trim() ? <b className="break-words">{fillTemplate(header, { [String(variableNumbers(header)[0] ?? 1)]: headerExample })}</b> : null}
        <span className="whitespace-pre-wrap break-words">{body.trim() ? fillTemplate(body, exampleValues) : 'Escribe el mensaje para verlo aquí.'}</span>
        {footer.trim() ? <span className="break-words text-[12px] text-muted">{footer}</span> : null}
        {buttons.some((b) => shownText(b)) ? (
          <span className="flex flex-wrap gap-1.5 pt-1">
            {ordered.map((i) => buttons[i]!).filter((b) => shownText(b)).map((b, i) => <span key={i} className="rounded-full border border-line bg-surface px-2.5 py-0.5 text-[12px] font-semibold text-accent">{shownText(b)}</span>)}
          </span>
        ) : null}
      </div>
      {error ? <Alert>{error}</Alert> : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={onClose}>Cancelar</Button>
        <Button variant="primary" loading={create.isPending} onClick={submit}>Enviar a revisión de Meta</Button>
      </div>
    </Modal>
  );
}
