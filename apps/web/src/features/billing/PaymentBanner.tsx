import { Link } from 'react-router-dom';
import { pauseDate, type PaymentStatus } from './usePaymentStatus';

/**
 * Aviso de cobro pendiente del plan (ADR-103): durante los 3 días de gracia lo ve toda la empresa; quien administra la facturación tiene el botón para pagar. También lo ve, en pausa, quien entra
 * en solo lectura desde la agencia o el soporte.
 */
export function PaymentBanner({ status }: { status: PaymentStatus }) {
  if (!status.due_since || !status.pause_at) return null;
  const ended = status.reason === 'cancelled';
  return (
    <div role="region" aria-label="Cobro del plan pendiente" className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-warn-soft px-4 py-2.5 text-[13px] text-warn">
      <span>
        {status.paused ? (
          <><b>{ended ? 'Cuenta en pausa: tu plan terminó.' : 'Cuenta en pausa por falta de pago.'}</b> No se borró nada: al pagar el plan, la cuenta se reactiva sola.</>
        ) : (
          <><b>{ended ? 'Tu plan cancelado terminó.' : 'No pudimos cobrar tu plan.'}</b> Tu equipo sigue trabajando hasta el {pauseDate(status.pause_at)}; después la cuenta queda en pausa hasta que se pague.</>
        )}
        {status.can_pay ? null : ' Avisa a quien administra la cuenta.'}
      </span>
      {status.can_pay ? (
        <Link to="/settings/billing" className="inline-flex min-h-9 items-center rounded-[10px] px-3 py-1.5 text-[12.5px] font-semibold text-[color:var(--on-grad)] [background:var(--grad)]">
          Pagar ahora
        </Link>
      ) : null}
    </div>
  );
}
