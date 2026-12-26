import { friendlyError } from '../../lib/errors';
import { Alert, Spinner } from '../../ui/controls';
import { Modal } from '../../ui/Modal';
import { PlanChoices } from './PlanChoices';
import { useBilling } from './useBilling';

/** Elegir y pagar un plan desde la pantalla de la prueba vencida (ADR-102): la cuenta está en pausa, pero «Plan y pagos» sigue disponible. */
export function PlansDialog({ onClose }: { onClose: () => void }) {
  const q = useBilling();
  return (
    <Modal title="Elige tu plan" onClose={onClose} xl>
      <div className="grid gap-3">
        {q.isLoading ? <Spinner label="Cargando planes" /> : null}
        {q.isError ? <Alert>{friendlyError(q.error, 'No pudimos cargar los planes.')}</Alert> : null}
        {q.data ? <PlanChoices data={q.data} /> : null}
      </div>
    </Modal>
  );
}
