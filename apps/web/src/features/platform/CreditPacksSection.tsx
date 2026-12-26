import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api } from '../../lib/api';
import { friendlyError } from '../../lib/errors';
import { Alert, Button, Field, Input, Spinner } from '../../ui/controls';
import { Modal } from '../../ui/Modal';
import { Pill } from '../../ui/Pill';
import { money } from '../billing/useBilling';

interface Pack {
  id: string;
  name: string;
  credits: number;
  price_amount: string;
  currency: string;
  active: boolean;
  sort: number;
}
type PackInput = Pick<Pack, 'name' | 'credits' | 'price_amount' | 'currency' | 'active'>;

function usePacks() {
  return useQuery({ queryKey: ['platform', 'credit-packs'], queryFn: () => api<{ items: Pack[] }>('/platform/billing/credit-packs') });
}
function usePackMutations() {
  const qc = useQueryClient();
  const done = () => qc.invalidateQueries({ queryKey: ['platform', 'credit-packs'] });
  return {
    create: useMutation({ mutationFn: (b: PackInput) => api<Pack>('/platform/billing/credit-packs', { method: 'POST', body: b }), onSettled: done }),
    update: useMutation({ mutationFn: ({ id, patch }: { id: string; patch: Partial<PackInput> }) => api<Pack>(`/platform/billing/credit-packs/${id}`, { method: 'PATCH', body: patch }), onSettled: done }),
  };
}

function PackDialog({ pack, onClose }: { pack: Pack | null; onClose: () => void }) {
  const [name, setName] = useState(pack?.name ?? '');
  const [credits, setCredits] = useState(pack ? String(pack.credits) : '');
  const [price, setPrice] = useState(pack?.price_amount ?? '');
  const [currency, setCurrency] = useState(pack?.currency ?? 'USD');
  const [errors, setErrors] = useState<{ name?: string; credits?: string; price?: string; currency?: string }>({});
  const [formError, setFormError] = useState<string>();
  const { create, update } = usePackMutations();
  function submit(e: FormEvent) {
    e.preventDefault();
    const next: typeof errors = {};
    if (name.trim() === '' || name.trim().length > 80) next.name = 'Escribe un nombre de hasta 80 caracteres';
    const c = Number(credits.trim());
    if (!/^\d+$/.test(credits.trim()) || c < 1 || c > 10_000_000) next.credits = 'Un número entero de 1 a 10 000 000';
    const p = price.trim().replace(',', '.');
    if (!/^\d{1,7}(\.\d{1,2})?$/.test(p) || Number(p) <= 0) next.price = 'Un importe mayor que 0, como 10 o 10.50';
    const cur = currency.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(cur)) next.currency = 'Tres letras, como USD';
    setErrors(next);
    setFormError(undefined);
    if (Object.keys(next).length > 0) return;
    const body: PackInput = { name: name.trim(), credits: c, price_amount: p, currency: cur, active: pack?.active ?? true };
    const onError = (err: unknown) => setFormError(friendlyError(err));
    if (pack) update.mutate({ id: pack.id, patch: body }, { onSuccess: onClose, onError });
    else create.mutate(body, { onSuccess: onClose, onError });
  }
  return (
    <Modal title={pack ? `Editar «${pack.name}»` : 'Nuevo paquete de créditos'} onClose={onClose}>
      <form onSubmit={submit} noValidate className="grid gap-3.5">
        <Field label="Nombre" error={errors.name}>{(p) => <Input {...p} value={name} onChange={(e) => setName(e.target.value)} placeholder="500 créditos" autoFocus />}</Field>
        <div className="grid gap-3 min-[480px]:grid-cols-3">
          <Field label="Créditos" error={errors.credits}>{(p) => <Input {...p} inputMode="numeric" value={credits} onChange={(e) => setCredits(e.target.value)} />}</Field>
          <Field label="Precio" error={errors.price}>{(p) => <Input {...p} inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} />}</Field>
          <Field label="Moneda" error={errors.currency}>{(p) => <Input {...p} maxLength={3} value={currency} onChange={(e) => setCurrency(e.target.value)} />}</Field>
        </div>
        <p className="text-[12px] text-muted">Cambiar el precio o los créditos no cambia lo que ya se vendió.</p>
        {formError ? <Alert>{formError}</Alert> : null}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancelar</Button>
          <Button type="submit" variant="primary" loading={create.isPending || update.isPending}>{pack ? 'Guardar cambios' : 'Crear paquete'}</Button>
        </div>
      </form>
    </Modal>
  );
}

/** Paquetes de créditos IA que las empresas compran en línea (ADR-102). Sin borrar: un paquete se desactiva. */
export function CreditPacksSection() {
  const q = usePacks();
  const { update } = usePackMutations();
  const [editing, setEditing] = useState<Pack | 'new' | null>(null);
  return (
    <section aria-label="Paquetes de créditos IA" className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-[15px] font-bold">Paquetes de créditos IA</h2>
          <p className="text-[13px] text-muted">Las empresas los compran en línea desde «Plan y pagos»; los créditos se suman cuando la pasarela confirma el pago.</p>
        </div>
        <Button variant="primary" disabled={!q.isSuccess} onClick={() => setEditing('new')}>Nuevo paquete</Button>
      </div>
      {q.isPending ? <Spinner label="Cargando paquetes" /> : null}
      {q.isError ? <Alert>{friendlyError(q.error, 'No pudimos cargar los paquetes.')}</Alert> : null}
      {q.isSuccess && q.data.items.length === 0 ? <p className="rounded-2xl border border-dashed border-line p-6 text-center text-[13px] text-muted">Todavía no hay paquetes de créditos a la venta.</p> : null}
      {q.isSuccess && q.data.items.length > 0 ? (
        <ul aria-label="Paquetes" className="divide-y divide-line rounded-2xl border border-line bg-surface">
          {q.data.items.map((k) => (
            <li key={k.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-[13.5px]">
              <b className="min-w-0 flex-1">{k.name}</b>
              <span className="text-muted">{k.credits.toLocaleString('es-EC')} créditos · {money(k.price_amount, k.currency)}</span>
              <Pill kind={k.active ? 'ok' : 'muted'}>{k.active ? 'A la venta' : 'Desactivado'}</Pill>
              <Button className="!px-3 !py-1.5 !text-[12.5px]" aria-label={`Editar ${k.name}`} onClick={() => setEditing(k)}>Editar</Button>
              <Button className="!px-3 !py-1.5 !text-[12.5px]" loading={update.isPending && update.variables?.id === k.id} onClick={() => update.mutate({ id: k.id, patch: { active: !k.active } })}>
                {k.active ? 'Desactivar' : 'Activar'}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {editing ? <PackDialog pack={editing === 'new' ? null : editing} onClose={() => setEditing(null)} /> : null}
    </section>
  );
}
