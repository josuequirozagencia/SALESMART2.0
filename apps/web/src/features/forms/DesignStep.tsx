import { luminance } from '../../lib/color';
import { Field, Input } from '../../ui/controls';
import { BUTTON_PALETTE, HEX, type Draft, type Edit } from './formDraft';
import { STEP_TITLE } from './parts';
import type { ButtonShape, FormDesign } from './useForms';

const SHAPES: ReadonlyArray<{ value: ButtonShape; label: string; cls: string }> = [
  { value: 'square', label: 'Cuadrado', cls: 'rounded-none' },
  { value: 'rounded', label: 'Redondeado', cls: 'rounded-[7px]' },
  { value: 'pill', label: 'Píldora', cls: 'rounded-full' },
];

/** Paso 5: el botón de enviar y lo que pasa después. Cada cambio se ve al instante en la vista previa. */
export function DesignStep({ d, edit }: { d: Draft; edit: Edit }) {
  const design = (patch: Partial<FormDesign>): void => edit({ design: { ...d.design, ...patch } });
  const color = d.design.button_color.toLowerCase();
  const valid = HEX.test(color);
  return (
    <div className="grid gap-5">
      <section aria-label="Botón de enviar" className="grid gap-3">
        <h2 className={STEP_TITLE}>Botón de enviar</h2>
        <Field label="Texto del botón" required>{(p) => <Input {...p} value={d.design.button_text} maxLength={40} placeholder="Enviar" onChange={(e) => design({ button_text: e.target.value })} />}</Field>
        <div className="grid gap-2">
          <span className="text-[12.5px] font-semibold">Color</span>
          <div role="radiogroup" aria-label="Colores rápidos" className="flex flex-wrap gap-2">
            {BUTTON_PALETTE.map((c) => (
              <button key={c} type="button" role="radio" aria-checked={color === c} aria-label={`Color ${c}`} onClick={() => design({ button_color: c })} style={{ backgroundColor: c }} className={`size-11 rounded-full border-2 md:size-9 ${color === c ? 'border-fg ring-2 ring-accent' : 'border-line'}`} />
            ))}
          </div>
          <div className="flex items-end gap-2">
            <Field label="Otro color">{(p) => <input {...p} type="color" value={valid ? color : '#6a44f2'} onChange={(e) => design({ button_color: e.target.value.toLowerCase() })} className="h-[46px] w-16 cursor-pointer rounded-[10px] border border-line bg-surface p-1" />}</Field>
            <div className="w-36"><Field label="Código del color" {...(valid ? {} : { error: 'Usa la forma #6a44f2' })}>{(p) => <Input {...p} value={d.design.button_color} maxLength={7} spellCheck={false} onChange={(e) => design({ button_color: e.target.value.trim() })} />}</Field></div>
          </div>
          <p className="text-[12.5px] text-muted">El texto del botón se pone claro u oscuro solo, para que se lea sobre el color que elijas.{valid && (luminance(color) ?? 0) > 0.85 ? ' Este color casi no se distingue del fondo blanco del formulario.' : ''}</p>
        </div>
        <div className="grid gap-2">
          <span className="text-[12.5px] font-semibold">Forma</span>
          <div role="radiogroup" aria-label="Forma del botón" className="grid grid-cols-3 gap-2">
            {SHAPES.map((s) => (
              <button key={s.value} type="button" role="radio" aria-checked={d.design.button_shape === s.value} onClick={() => design({ button_shape: s.value })} className={`grid min-h-16 place-items-center gap-1.5 rounded-xl border p-2 text-[12.5px] font-semibold ${d.design.button_shape === s.value ? 'border-accent bg-accent-soft text-accent' : 'border-line bg-surface'}`}>
                <span aria-hidden="true" className={`h-5 w-14 bg-current ${s.cls}`} />{s.label}
              </button>
            ))}
          </div>
        </div>
      </section>
      <section aria-label="Después de enviar" className="grid gap-3">
        <h2 className={STEP_TITLE}>Después de enviar</h2>
        <Field label="Mensaje de agradecimiento" required>{(p) => <Input {...p} value={d.thanks_message} maxLength={300} onChange={(e) => edit({ thanks_message: e.target.value })} />}</Field>
        <Field label="Redirigir después de enviar (opcional)" hint={d.booking ? 'Debe empezar con https://. Se abre después de agendar.' : 'Debe empezar con https://. Si lo dejas vacío, se muestra el mensaje.'}>{(p) => <Input {...p} type="url" value={d.redirect_url} maxLength={500} onChange={(e) => edit({ redirect_url: e.target.value })} />}</Field>
      </section>
    </div>
  );
}
