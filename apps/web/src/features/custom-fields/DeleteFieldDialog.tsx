import { friendlyError } from '../../lib/errors';
import type { CustomField } from '../../lib/types';
import { Alert, Button, Spinner } from '../../ui/controls';
import { Modal } from '../../ui/Modal';
import { useDeleteField, useFieldUsage } from './useCustomFields';

/** Confirmación para eliminar un campo archivado: dice qué se pierde de vista y, si un formulario o una automatización lo usa, por qué no se puede. */
export function DeleteFieldDialog({ field, onClose }: { field: CustomField; onClose: () => void }) {
  const usage = useFieldUsage(field.id);
  const del = useDeleteField();
  const u = usage.data;
  const blockers = u ? [...u.forms.map((f) => `Formulario «${f.name}»`), ...u.automations.map((a) => `Automatización «${a.name}»`)] : [];

  return (
    <Modal title={`Eliminar «${field.name}»`} onClose={onClose}>
      {usage.isPending ? <div className="grid place-items-center py-4 text-muted"><Spinner label="Revisando dónde se usa" /></div> : null}
      {usage.isError ? <Alert>{friendlyError(usage.error, 'No pudimos revisar dónde se usa el campo.')}</Alert> : null}
      {u && blockers.length > 0 ? (
        <>
          <Alert kind="info">No se puede eliminar todavía. Quita el campo de aquí y vuelve a intentarlo:</Alert>
          <ul className="grid list-disc gap-1 pl-5 text-[13.5px]">{blockers.map((b) => <li key={b}>{b}</li>)}</ul>
        </>
      ) : null}
      {u && blockers.length === 0 ? (
        <div className="grid gap-2 text-[13.5px]">
          <p>
            {u.contacts === 0 ? 'Ningún contacto tiene dato en este campo.' : u.contacts === 1 ? '1 contacto tiene dato en este campo.' : `${u.contacts} contactos tienen dato en este campo.`}{' '}
            El campo dejará de verse en todas las pantallas y no se podrá restaurar desde aquí. Los datos no se borran.
          </p>
          <p className="text-muted">Su variable <code>{`{{contact.${field.key}}}`}</code> queda reservada: los textos que la usen ya no tendrán ese dato.</p>
        </div>
      ) : null}
      {del.isError ? <Alert>{friendlyError(del.error, 'No pudimos eliminar el campo.')}</Alert> : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={onClose}>Cancelar</Button>
        {u && blockers.length === 0 ? (
          <Button variant="danger" loading={del.isPending} onClick={() => del.mutate(field.id, { onSuccess: onClose })}>Eliminar campo</Button>
        ) : null}
      </div>
    </Modal>
  );
}
