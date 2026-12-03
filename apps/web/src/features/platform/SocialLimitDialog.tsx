import { useState } from 'react';
import { friendlyError } from '../../lib/errors';
import type { Company } from '../../lib/types';
import { Alert, Button, Field, Input } from '../../ui/controls';
import { Modal } from '../../ui/Modal';
import { useSetSocialLimit } from './useCompanies';

/**
 * Cuántas cuentas de Facebook, Instagram y WhatsApp puede conectar una empresa por Zernio (ADR-82 #11): cada cuenta conectada la paga la plataforma. Bajarlo no desconecta las que ya están;
 * solo frena conexiones nuevas. 0 = no puede conectar ninguna.
 */
export function SocialLimitDialog({ company, onClose }: { company: Company; onClose: () => void }) {
  const [value, setValue] = useState(String(company.social_account_limit));
  const [error, setError] = useState<string>();
  const save = useSetSocialLimit();
  const limit = Number(value.trim());
  const valid = /^\d{1,2}$/.test(value.trim()) && limit <= 50;

  function confirm(): void {
    setError(undefined);
    save.mutate({ id: company.id, limit }, { onSuccess: onClose, onError: (e) => setError(friendlyError(e, 'No se pudo cambiar el tope')) });
  }

  return (
    <Modal title={`Cuentas sociales de ${company.name}`} onClose={onClose}>
      <Field label="Máximo de cuentas conectadas" hint="Facebook, Instagram y WhatsApp a través de Zernio: cada una tiene costo para la plataforma. Bajarlo no desconecta las que ya están." error={value.trim() !== '' && !valid ? 'Escribe un número de 0 a 50' : undefined}>
        {(f) => <Input {...f} inputMode="numeric" value={value} onChange={(e) => setValue(e.target.value)} />}
      </Field>
      {error ? <Alert>{error}</Alert> : null}
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>Cancelar</Button>
        <Button variant="primary" disabled={!valid || limit === company.social_account_limit} loading={save.isPending} onClick={confirm}>Guardar</Button>
      </div>
    </Modal>
  );
}
