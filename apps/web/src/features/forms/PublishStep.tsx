import { useState } from 'react';
import { Alert, Button, Field } from '../../ui/controls';
import { CopyField } from '../../ui/CopyField';
import { Pill } from '../../ui/Pill';
import { domainsOf, type Draft, type Edit } from './formDraft';
import { areaCls, STATUS_KIND, STATUS_LABEL, STEP_TITLE } from './parts';
import type { FormDetail } from './useForms';

/** Un texto de código listo para copiar (el que se pega en la página del cliente). */
function CodeBlock({ label, code }: { label: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* sin permiso del portapapeles: el código sigue visible para copiarlo a mano */
    }
  };
  return (
    <div className="grid min-w-0 gap-1">
      <span className="flex items-center justify-between gap-2 text-[12.5px] font-semibold">{label}<Button className="!px-3 !py-1 !text-[12px] max-md:min-h-11" aria-label={`Copiar ${label}`} onClick={() => void copy()}>{copied ? 'Copiado' : 'Copiar'}</Button></span>
      <pre aria-label={label} className="max-h-[180px] overflow-auto whitespace-pre-wrap break-all rounded-xl bg-surface2 p-3 font-mono text-[12px]">{code}</pre>
    </div>
  );
}

/** Paso 6: publicar o pausar, el enlace para compartir y el código para poner el formulario en una página. */
export function PublishStep({ form, d, edit, busy, onPublish, onPause, onDelete }: { form: FormDetail; d: Draft; edit: Edit; busy: boolean; onPublish: () => void; onPause: () => void; onDelete: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const origin = window.location.origin;
  const page = `${origin}/v1/public/forms/${form.public_token}/page`;
  const script = `<script src="${origin}/v1/embed/v1.js" data-form="${form.public_token}" async></script>`;
  const iframe = `<iframe src="${page}" title="${form.name.replace(/["<>&]/g, '')}" width="100%" height="640" style="border:0" loading="lazy"></iframe>`;
  const tracked = [d.mark_lead ? ['salesmart:lead', 'Lead'] : null, d.mark_registration ? ['salesmart:registration', 'CompleteRegistration'] : null, d.booking ? ['salesmart:booking', 'Schedule'] : null].filter((x): x is [string, string] => x !== null);
  const pixel = `<script>\n${tracked.map(([on, event]) => `window.addEventListener('${on}', function (e) {\n  if (window.fbq) fbq('track', '${event}', {}, { eventID: e.detail.event_id });\n});\n`).join('')}</script>`;
  const live = form.status === 'published';
  return (
    <div className="grid gap-5">
      <section aria-label="Estado" className="grid gap-2">
        <p className="flex flex-wrap items-center gap-2 text-[13.5px]">Estado: <Pill kind={STATUS_KIND[form.status]}>{STATUS_LABEL[form.status]}</Pill><span className="text-muted">{live ? 'Recibe envíos.' : 'No recibe envíos.'}</span></p>
        {form.missing.length > 0 ? <Alert kind="info">Para publicarlo: {form.missing.join('; ')}.</Alert> : null}
        <div>{live ? <Button loading={busy} onClick={onPause}>Pausar</Button> : <Button variant="primary" loading={busy} onClick={onPublish}>Publicar formulario</Button>}</div>
      </section>
      <section aria-label="Enlace para compartir" className="grid gap-2">
        <h2 className={STEP_TITLE}>Enlace para compartir</h2>
        <CopyField label="Enlace público del formulario" value={page} />
        <p className="text-[12.5px] text-muted">{live ? 'Sirve para tus anuncios, tu biografía de Instagram o un mensaje: abre el formulario sin necesidad de tener una página.' : 'Funcionará cuando publiques el formulario.'} {live ? <a className="font-semibold text-accent hover:underline" href={page} target="_blank" rel="noreferrer">Abrir el formulario</a> : null}</p>
      </section>
      <section aria-label="Código para tu página" className="grid min-w-0 gap-3">
        <h2 className={STEP_TITLE}>Ponlo en tu página</h2>
        <Field label="Dominios de tu página" hint="Uno por línea: «mi-sitio.com» o «*.mi-sitio.com» (con sus subdominios). El código solo funciona en esas páginas.">
          {(p) => <textarea {...p} className={areaCls} value={d.domains} placeholder="mi-sitio.com" onChange={(e) => edit({ domains: e.target.value })} />}
        </Field>
        {domainsOf(d.domains).length === 0 ? <Alert kind="info">Para usar el código en tu página, escribe antes su dominio. El enlace para compartir funciona sin esto.</Alert> : null}
        <CodeBlock label="Código para incrustar (recomendado)" code={script} />
        <CodeBlock label="Código de iframe" code={iframe} />
        {tracked.length > 0 ? (
          <>
            <CodeBlock label="Para medir con el Pixel de Meta (opcional)" code={pixel} />
            <p className="text-[12.5px] text-muted">Con el código para incrustar, tu página recibe cada evento con el identificador que también enviamos a Meta: así el Pixel y la API de Conversiones lo cuentan una sola vez. En un iframe el navegador no comparte las cookies de tu sitio, así que la coincidencia es menor.</p>
          </>
        ) : null}
        {!d.mark_lead ? <p className="text-[12.5px] text-muted">Este formulario no marca «Lead» al enviar, así que tu página no necesita código del Pixel para el Lead: lo mandamos a Meta cuando la persona recibe la etiqueta. Al enviar, tu página recibe el evento «salesmart:submit».</p> : null}
        {d.booking && !d.mark_lead ? <p className="text-[12.5px] text-muted">Cuando alguien reserva, tu página recibe además «salesmart:booking».</p> : null}
        {d.booking && d.mark_lead ? <p className="text-[12.5px] text-muted">Cuando alguien reserva, tu página recibe además «salesmart:booking». Y en «salesmart:lead», <code>e.detail.qualified</code> dice si la persona pasó el filtro.</p> : null}
      </section>
      <section aria-label="Borrar" className="grid gap-2 border-t border-line pt-3">
        {confirm ? (
          <p className="flex flex-wrap items-center gap-2 text-[13px]">¿Borrar este formulario? Deja de recibir envíos y lo recibido se conserva en los contactos.
            <Button variant="danger" loading={busy} onClick={onDelete}>Sí, borrar</Button>
            <Button onClick={() => setConfirm(false)}>No</Button>
          </p>
        ) : <div><Button variant="danger" onClick={() => setConfirm(true)}>Borrar formulario</Button></div>}
      </section>
    </div>
  );
}
