import { useState } from 'react';
import { friendlyError } from '../../lib/errors';
import { Alert, Button, Field, Spinner } from '../../ui/controls';
import { Modal } from '../../ui/Modal';
import { usePhoneRequest, useSavePhoneRequest, type PhoneRequestSettings } from './usePhoneRequest';

const SMALL = '!px-3 !py-2 !text-[12.5px]';
const MAX = 500;
const areaCls = 'w-full rounded-[11px] border border-line-strong bg-surface px-3 py-[11px] text-[14px] font-normal text-fg';
export const PHONE_REQUEST_TITLE = 'Pedir el teléfono';

/**
 * Configuración › Conexiones › WhatsApp oficial (ADR-81, 81.2): quien escribe con un nombre de usuario puede no mostrarnos su teléfono. Aquí se decide si se le pide solo, una vez por conversación, con el
 * botón «Compartir contacto» de WhatsApp, y con qué texto. Siempre se puede pedir a mano desde la conversación.
 */
export function PhoneRequestDialog({ onClose }: { onClose: () => void }) {
  const q = usePhoneRequest();
  return (
    <Modal title={PHONE_REQUEST_TITLE} onClose={onClose} wide>
      <p className="text-[13px] text-muted">
        Algunas personas usan un <b className="text-fg">nombre de usuario</b> en WhatsApp y no muestran su número. Si te escriben así, podemos pedirles que lo compartan con un botón de WhatsApp; lo que compartan se guarda en su ficha. Solo se guarda lo que
        la persona comparte con ese botón.
      </p>
      {q.isPending ? <div className="grid place-items-center py-6 text-muted"><Spinner label="Cargando los ajustes" /></div> : null}
      {q.isError ? <Alert>{friendlyError(q.error, 'No pudimos cargar los ajustes.')} <Button variant="link" onClick={() => void q.refetch()}>Reintentar</Button></Alert> : null}
      {q.isSuccess ? <Form s={q.data} /> : null}
      <div className="flex justify-end"><Button className={SMALL} onClick={onClose}>Cerrar</Button></div>
    </Modal>
  );
}

function Form({ s }: { s: PhoneRequestSettings }) {
  const save = useSavePhoneRequest();
  const [auto, setAuto] = useState(s.auto_enabled);
  const [custom, setCustom] = useState(s.body !== null);
  const [text, setText] = useState(s.body ?? s.default_body);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const tooLong = text.trim().length > MAX;
  const empty = custom && text.trim() === '';

  function submit(): void {
    setError(undefined);
    setNotice(undefined);
    save.mutate({ auto_enabled: auto, body: custom ? text.trim() : null }, { onSuccess: () => setNotice('Cambios guardados.'), onError: (e) => setError(friendlyError(e, 'No pudimos guardar los cambios.')) });
  }

  return (
    <div className="grid gap-3">
      <label className="flex items-start gap-2 text-[13.5px]">
        <input type="checkbox" className="mt-1" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
        <span><b>Pedirlo automáticamente</b><span className="block text-[12.5px] text-muted">Una sola vez por conversación, cuando alguien escribe sin que tengamos su teléfono. No cuenta como respuesta de tu equipo.</span></span>
      </label>
      <label className="flex items-start gap-2 text-[13.5px]">
        <input type="checkbox" className="mt-1" checked={custom} onChange={(e) => setCustom(e.target.checked)} />
        <span><b>Usar mi propio texto</b><span className="block text-[12.5px] text-muted">Si no, se envía el texto de siempre.</span></span>
      </label>
      <Field label="Mensaje que verá la persona" hint={`${text.trim().length}/${MAX}. Debajo del mensaje aparece el botón «Compartir contacto» de WhatsApp.`} error={tooLong ? `Máximo ${MAX} caracteres` : empty ? 'Escribe el texto o desmarca la opción' : undefined}>
        {(f) => <textarea {...f} className={areaCls} rows={3} value={custom ? text : s.default_body} disabled={!custom} maxLength={MAX + 50} onChange={(e) => setText(e.target.value)} />}
      </Field>
      {error ? <Alert>{error}</Alert> : null}
      {notice ? <Alert kind="ok">{notice}</Alert> : null}
      <div><Button variant="primary" className={SMALL} loading={save.isPending} disabled={tooLong || empty} onClick={submit}>Guardar</Button></div>
    </div>
  );
}
