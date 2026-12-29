import { useRef } from 'react';
import { Button, Field, Input } from '../../ui/controls';
import { applyMark, type Draft, type Edit, type Mark } from './formDraft';
import { areaCls, STEP_TITLE } from './parts';

const MARKS: ReadonlyArray<{ mark: Mark; label: string }> = [
  { mark: 'bold', label: 'Negrita' },
  { mark: 'list', label: 'Lista' },
  { mark: 'link', label: 'Enlace' },
];

/** El encabezado del formulario (ADR-104): el título y el detalle que la persona lee antes de contestar o de elegir la hora. Vacío = no se muestra. */
export function HeadingSection({ d, edit }: { d: Draft; edit: Edit }) {
  const area = useRef<HTMLTextAreaElement>(null);
  const put = (mark: Mark): void => {
    const el = area.current;
    if (!el) return;
    const next = applyMark(d.intro, el.selectionStart, el.selectionEnd, mark);
    if (next.text.length > 2000) return;
    edit({ intro: next.text });
    // El cuadro recibe el texto nuevo en el siguiente dibujo: después se deja marcado lo que la persona va a escribir
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(next.from, next.to);
    });
  };
  return (
    <section aria-label="Encabezado" className="grid gap-3">
      <div>
        <h2 className={STEP_TITLE}>Encabezado <span className="font-normal text-muted">(opcional)</span></h2>
        <p className="text-[12.5px] text-muted">Lo que lee la persona al entrar: de qué trata la reunión y qué debe saber.{d.booking ? ' La duración y si es videollamada se muestran solas.' : ''}</p>
      </div>
      <Field label="Título">{(p) => <Input {...p} value={d.heading} maxLength={120} placeholder="Agenda tu auditoría de marketing" onChange={(e) => edit({ heading: e.target.value })} />}</Field>
      <Field label="Texto" hint="Cada línea que empieza con un guion es un punto de la lista.">{(p) => <textarea {...p} ref={area} className={`${areaCls} min-h-[140px]`} value={d.intro} maxLength={2000} onChange={(e) => edit({ intro: e.target.value })} />}</Field>
      <div role="group" aria-label="Formato del texto" className="flex flex-wrap gap-2">
        {MARKS.map((m) => <Button key={m.mark} className="!px-3 !py-1.5 !text-[12.5px] max-md:min-h-11" onClick={() => put(m.mark)}>{m.label}</Button>)}
      </div>
    </section>
  );
}
