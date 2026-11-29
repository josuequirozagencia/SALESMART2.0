import { useRef, useState } from 'react';
import { friendlyError } from '../../lib/errors';
import { useBreakpoint } from '../../ui/breakpoints';
import { Alert, Button, Field } from '../../ui/controls';
import { Modal } from '../../ui/Modal';
import { SheetButton } from './SheetButton';
import { useUploadAttachment } from './useInbox';

interface PickedAttachment {
  id: string;
  filename: string | null;
  kind: string;
  mime_type: string;
}

const MEDIA = 'image/jpeg,image/png,video/mp4,video/3gpp';
const FILES = `${MEDIA},audio/*,application/pdf,application/msword,application/vnd.ms-excel,application/vnd.ms-powerpoint,application/vnd.openxmlformats-officedocument.*,text/plain,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt`;

/**
 * Elegir un archivo para adjuntar. Las notas de voz se graban directo desde el redactor (botón del micrófono), ya no aquí.
 * Por WhatsApp por QR (`originals`) esta es la opción de documentos, como en WhatsApp: «desde Archivos» o «foto o video», y lo elegido sale como archivo original (sin convertir). En escritorio,
 * donde este es el único botón para adjuntar, se ofrece además enviar la foto o el video para que se vea en el chat.
 */
export function AttachmentPicker({ conversationId, originals = false, onClose, onPicked }: { conversationId: string; originals?: boolean; onClose: () => void; onPicked: (a: PickedAttachment) => void }) {
  const upload = useUploadAttachment(conversationId);
  const mobile = useBreakpoint() === 'mobile';
  const filesRef = useRef<HTMLInputElement>(null);
  const originalMediaRef = useRef<HTMLInputElement>(null);
  const photoRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string>();

  const doUpload = async (file: File, asFile: boolean): Promise<void> => {
    setError(undefined);
    try {
      const picked = await upload.mutateAsync(asFile ? { asFile: file } : file);
      onPicked({ id: picked.id, filename: picked.filename, kind: picked.kind, mime_type: picked.mime_type } as PickedAttachment);
    } catch (e) {
      setError(friendlyError(e, 'No pudimos subir el archivo.'));
    }
  };

  const onFile = (asFile: boolean) => async (e: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (f) await doUpload(f, asFile);
  };

  return (
    <Modal title={originals && mobile ? 'Selecciona un documento' : 'Adjuntar archivo'} onClose={onClose}>
      {originals ? (
        <>
          {mobile ? null : (
            <div className="grid gap-1">
              <SheetButton icon="image" disabled={upload.isPending} hint="Se ve directo en el chat" onClick={() => photoRef.current?.click()}>Enviar foto o video</SheetButton>
              <p className="mt-2 text-[13px] font-semibold">Enviar como documento</p>
            </div>
          )}
          <p className="text-[13px] text-muted">Envía archivos originales de hasta 25 MB.</p>
          <div className="grid gap-1">
            <SheetButton icon="form" disabled={upload.isPending} onClick={() => filesRef.current?.click()}>Seleccionar desde Archivos</SheetButton>
            <SheetButton icon={mobile ? 'image' : 'plus'} disabled={upload.isPending} onClick={() => originalMediaRef.current?.click()}>Seleccionar foto o video</SheetButton>
          </div>
          <input ref={filesRef} type="file" hidden aria-label="Archivo original desde Archivos" accept={FILES} onChange={onFile(true)} />
          <input ref={originalMediaRef} type="file" hidden aria-label="Foto o video original" accept={MEDIA} onChange={onFile(true)} />
          <input ref={photoRef} type="file" hidden aria-label="Foto o video para ver en el chat" accept={MEDIA} onChange={onFile(false)} />
        </>
      ) : (
        <>
          <p className="text-[13px] text-muted">Elige un archivo (imagen, video, audio, documento). Tamaño máximo: 25 MB (documento), 16 MB (video/audio), 5 MB (imagen). Para una nota de voz usa el botón del micrófono.</p>
          <Field label="Archivo">
            {(p) => <input {...p} type="file" accept={FILES} onChange={onFile(false)} disabled={upload.isPending} />}
          </Field>
        </>
      )}
      {upload.isPending ? <p role="status" className="text-[12.5px] text-muted">Subiendo…</p> : null}
      {error ? <Alert>{error}</Alert> : null}
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>Cerrar</Button>
      </div>
    </Modal>
  );
}
