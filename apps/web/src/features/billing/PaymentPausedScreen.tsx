import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Alert, Button, LockIcon } from '../../ui/controls';
import { PlansDialog } from './PlansDialog';
import type { PaymentStatus } from './usePaymentStatus';

/** Cuenta en pausa porque no se pudo cobrar el plan y pasaron los 3 días de gracia (ADR-103). Nada se borra; pagar la reactiva sola. */
export function PaymentPausedScreen({ status, onLogout }: { status: PaymentStatus; onLogout: () => void }) {
  const [plans, setPlans] = useState(false);
  const [params] = useSearchParams();
  const back = params.get('pago');
  return (
    <div className="grid min-h-full place-items-center bg-bg p-4">
      <section aria-labelledby="pay-paused-title" className="grid w-[min(520px,100%)] justify-items-center gap-3.5 rounded-[20px] border border-line bg-surface p-[30px] text-center shadow-[var(--shadow)]">
        <div className="grid size-14 place-items-center rounded-full bg-warn-soft text-warn"><LockIcon /></div>
        <h1 id="pay-paused-title" className="text-[22px] font-bold">Tu cuenta está en pausa</h1>
        <p className="text-[13.5px] text-muted">{status.reason === 'cancelled' ? 'Tu plan cancelado terminó.' : 'No pudimos cobrar el plan.'} Tus datos, conversaciones y contactos están a salvo: no se borró nada. En cuanto se pague, la cuenta se reactiva sola.</p>
        {back === 'listo' ? <Alert kind="ok">Recibimos tu pago. En cuanto la pasarela lo confirme, la cuenta se reactiva (suele tardar unos segundos).</Alert> : null}
        {status.can_pay ? (
          <Button variant="primary" block onClick={() => setPlans(true)}>Pagar ahora</Button>
        ) : (
          <p className="w-full rounded-xl border border-dashed border-line p-3 text-[12.5px] text-muted">Pide a quien administra la cuenta que pague el plan para reactivarla.</p>
        )}
        <Button variant="link" onClick={onLogout}>Cerrar sesión</Button>
      </section>
      {plans ? <PlansDialog onClose={() => setPlans(false)} /> : null}
    </div>
  );
}
