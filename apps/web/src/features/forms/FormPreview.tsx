import { useEffect, useRef, useState } from 'react';

/**
 * Vista previa en vivo (ADR-98): el teléfono carga `/v1/embed/preview`, la misma pieza de código que se pega en la página del cliente, y le manda el borrador en cada cambio. Lo que se ve es lo que verá
 * el visitante. No pide ni envía datos: «Enviar» solo valida y enseña el agradecimiento.
 */
export function FormPreview({ form }: { form: { name: string } }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(0);
  useEffect(() => {
    const onMessage = (e: MessageEvent): void => {
      if (e.origin !== window.location.origin || e.source !== frame.current?.contentWindow) return;
      if ((e.data as { type?: unknown } | null)?.type === 'salesmart:preview-ready') setReady((n) => n + 1);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);
  const text = JSON.stringify(form);
  useEffect(() => {
    if (ready > 0) frame.current?.contentWindow?.postMessage({ type: 'salesmart:preview', form: JSON.parse(text) as unknown }, window.location.origin);
  }, [text, ready]);
  return (
    <section aria-label="Vista previa" className="grid justify-items-center gap-2">
      <div className="w-full max-w-[340px] overflow-hidden rounded-[34px] border-[9px] border-[#14153a] bg-white shadow-[var(--shadow)]">
        <div aria-hidden="true" className="grid h-6 place-items-center bg-[#14153a]"><span className="h-1.5 w-14 rounded-full bg-white/25" /></div>
        <iframe ref={frame} title="Vista previa del formulario" src="/v1/embed/preview" className="block h-[560px] w-full border-0 bg-white" />
      </div>
      <p className="max-w-[340px] text-center text-[12px] text-muted">Así lo ve tu cliente en el teléfono. Puedes probarlo: aquí no se envía nada.</p>
    </section>
  );
}
