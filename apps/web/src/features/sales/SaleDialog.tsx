import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { api } from '../../lib/api';
import { celebrationPlan, playCashRegister, prefersReducedMotion, primeCelebrationAudio } from '../../lib/celebrate';
import { useSession } from '../../lib/session';
import { Confetti } from '../../ui/Confetti';
import { friendlyError } from '../../lib/errors';
import { money } from '../../lib/format';
import type { Conversation } from '../../lib/types';
import { Alert, Button, Field, Input, Spinner } from '../../ui/controls';
import { Modal } from '../../ui/Modal';
import { QueueAssignForm } from '../inbox/ConversationQueue';
import { personName } from '../inbox/inboxFormat';
import { METHOD_LABEL, useContactSaleOptions, useCreateSale, useIdempotencyKey, useSaleOptions, type ContactSaleOptions, type PaymentMethod, type SaleOptions, type SaleOrigin } from './useSales';

const selectCls = 'w-full rounded-[10px] border border-line bg-surface px-3 py-[11px] text-[14px] font-normal text-fg';
const MONEY = /^\d{1,9}([.,]\d{1,2})?$/;
const asMoney = (v: string): string => v.trim().replace(',', '.');
const cents = (v: string): number => Math.round(Number(asMoney(v)) * 100);

const BLOCKED: Record<NonNullable<ReturnType<typeof useSaleOptions>['data']>['blocked'] & string, string> = {
  no_queue: 'Esta conversación no pertenece a ningún departamento: sin departamento no hay catálogo para vender.',
  no_products: 'El departamento de esta conversación no tiene productos o servicios activos. Un administrador puede agregarlos en Departamentos.',
  unassigned: 'La conversación aún no tiene asesor: asígnala o tómala antes de registrar la venta.',
  not_owner: 'Solo quien tiene asignada la conversación, o un administrador, puede registrar la venta.',
};

/** De dónde saca el formulario sus datos: una conversación o un contacto. El formulario y el envío son los mismos. */
interface SaleSource {
  loading: boolean;
  error: string | undefined;
  /** Lo que impide vender (aviso y, si aplica, un botón). Con aviso no hay formulario. */
  blocked: ReactNode;
  ready: boolean;
  currency: string;
  products: SaleOptions['products'];
  /** Si la persona puede cambiar el total de un producto negociable. */
  canNegotiate: boolean;
  summary: ReactNode;
  /** Selector de departamento (solo sin conversación). */
  picker?: ReactNode;
  /** Lo que va en la petición; null mientras falte elegir algo. */
  origin: SaleOrigin | null;
}

/**
 * Formulario de venta (F14, ADR-08/85): producto del catálogo del departamento, cantidad, TOTAL, abono inicial y método. El saldo se calcula (total − abono). La
 * llave de idempotencia se crea al abrir el formulario y se reutiliza si se reintenta el mismo envío: un doble clic no duplica la venta.
 */
function SaleForm({ source, onClose }: { source: SaleSource; onClose: () => void }) {
  const create = useCreateSale();
  const { state } = useSession();
  const [confetti, setConfetti] = useState(false);
  const idem = useIdempotencyKey();
  const [chosen, setProductId] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [total, setTotal] = useState('');
  const [totalEdited, setTotalEdited] = useState(false);
  const [down, setDown] = useState('');
  const [method, setMethod] = useState<PaymentMethod>('cash');
  const [note, setNote] = useState('');
  const [errors, setErrors] = useState<Partial<Record<'product' | 'quantity' | 'total' | 'down', string>>>({});
  const [error, setError] = useState<string>();
  const [done, setDone] = useState<{ amount: string; balance: string; currency: string }>();

  const { currency, products, canNegotiate } = source;
  const product = products.find((p) => p.id === chosen);
  // Al cambiar de departamento, el producto elegido antes deja de valer
  const productId = product?.id ?? '';
  const qty = /^\d+$/.test(quantity) ? Number(quantity) : 0;
  // El total es precio × cantidad. Solo en un producto negociable, y con permiso, la persona puede escribir otro (el servidor lo vuelve a comprobar)
  const suggested = product && qty > 0 ? ((cents(product.price) * qty) / 100).toFixed(2) : '';
  const editable = !!product && product.negotiable && canNegotiate;
  const shownTotal = totalEdited && editable ? total : suggested;
  const totalHint = !product
    ? 'Precio × cantidad.'
    : editable
      ? 'Precio negociable: se sugiere precio × cantidad y puedes ajustarlo.'
      : product.negotiable
        ? 'Precio × cantidad. Para ajustarlo necesitas el permiso «Cambiar el precio de productos negociables».'
        : 'Precio fijo: precio × cantidad.';
  const balance = MONEY.test(shownTotal.trim()) ? Math.max(cents(shownTotal) - (MONEY.test(down.trim()) ? cents(down) : 0), 0) : null;

  const submit = (): void => {
    // El audio se prepara AQUÍ, dentro del clic de la persona: así el navegador deja sonar cuando el servidor responda
    primeCelebrationAudio();
    const e: typeof errors = {};
    if (!product) e.product = source.origin ? 'Elige el producto o servicio' : 'Elige primero el departamento';
    if (qty < 1 || qty > 9999) e.quantity = 'Una cantidad entre 1 y 9999';
    if (!MONEY.test(shownTotal.trim()) || cents(shownTotal) <= 0) e.total = 'Un total mayor que 0 con hasta 2 decimales';
    const downOk = down.trim() === '' || MONEY.test(down.trim());
    if (!downOk) e.down = 'Un monto con hasta 2 decimales';
    else if (down.trim() !== '' && MONEY.test(shownTotal.trim()) && cents(down) > cents(shownTotal)) e.down = 'El abono no puede ser mayor que el total';
    setErrors(e);
    setError(undefined);
    if (Object.keys(e).length > 0 || !source.origin) return;
    const downAmount = down.trim() === '' ? 0 : cents(down);
    const input = {
      ...source.origin,
      product_id: productId,
      quantity: qty,
      amount: asMoney(shownTotal),
      ...(downAmount > 0 ? { down_payment: asMoney(down), method } : {}),
      ...(note.trim() ? { note: note.trim() } : {}),
    };
    create.mutate(
      {
        key: idem.keyFor(input),
        input,
      },
      {
        onSuccess: (s) => {
          setDone({ amount: s.amount, balance: s.balance, currency: s.currency });
          // Solo a quien registró la venta y solo si el servidor respondió bien (nunca al ver ventas ajenas ni al cargar las antiguas)
          if (state.status === 'authed') {
            const plan = celebrationPlan(state.me.user.id, state.me.organization.id, prefersReducedMotion());
            if (plan.sound) playCashRegister();
            if (plan.confetti) setConfetti(true);
          }
        },
        onError: (err) => setError(friendlyError(err, 'No se pudo registrar la venta')),
      },
    );
  };

  if (done) {
    return (
      <Modal title="Venta registrada" onClose={onClose}>
        {confetti ? <Confetti /> : null}
        <div role="status" aria-live="polite"><Alert kind="ok">Venta de {money(done.amount, done.currency)} registrada. {Number(done.balance) > 0 ? `Saldo por cobrar: ${money(done.balance, done.currency)}.` : 'Queda cobrada por completo.'}</Alert></div>
        <p className="text-[12.5px] text-muted">El contacto recibió la etiqueta «Venta» y está en la columna de ganados de Oportunidades. Los abonos siguientes se registran desde Ventas.</p>
        <div className="flex justify-end"><Button variant="primary" onClick={onClose}>Listo</Button></div>
      </Modal>
    );
  }

  return (
    <Modal title="Registrar venta" onClose={onClose}>
      {source.loading ? <div className="grid place-items-center py-6 text-muted"><Spinner label="Cargando el catálogo" /></div> : null}
      {source.error ? <Alert>{source.error}</Alert> : null}
      {source.blocked}
      {source.ready ? (
        <div className="grid gap-3">
          {source.summary}
          {source.picker}
          <Field label="Producto o servicio" error={errors.product}>
            {(f) => (
              <select {...f} value={productId} onChange={(e) => { setProductId(e.target.value); setTotalEdited(false); }} className={selectCls}>
                <option value="">Elige uno…</option>
                {products.map((p) => <option key={p.id} value={p.id}>{p.name} · {money(p.price, currency)}</option>)}
              </select>
            )}
          </Field>
          <div className="grid items-start gap-3 sm:grid-cols-2">
            <Field label="Cantidad" error={errors.quantity}>{(f) => <Input {...f} inputMode="numeric" value={quantity} onChange={(e) => { setQuantity(e.target.value); setTotalEdited(false); }} />}</Field>
            <Field label={`Total de la venta (${currency})`} error={errors.total} hint={totalHint}>
              {(f) => <Input {...f} inputMode="decimal" value={shownTotal} readOnly={!editable} onChange={(e) => { setTotal(e.target.value); setTotalEdited(true); }} />}
            </Field>
          </div>
          <div className="grid items-start gap-3 sm:grid-cols-2">
            <Field label="Abono inicial (opcional)" error={errors.down}>{(f) => <Input {...f} inputMode="decimal" value={down} placeholder="0.00" onChange={(e) => setDown(e.target.value)} />}</Field>
            <Field label="Método del abono">
              {(f) => (
                <select {...f} value={method} onChange={(e) => setMethod(e.target.value as PaymentMethod)} className={selectCls}>
                  {Object.entries(METHOD_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                </select>
              )}
            </Field>
          </div>
          <p className="text-[13px]" aria-live="polite">Saldo por cobrar: <b className="font-mono">{balance === null ? '—' : money((balance / 100).toFixed(2), currency)}</b></p>
          <Field label="Nota (opcional)">{(f) => <Input {...f} value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />}</Field>
        </div>
      ) : null}
      {error ? <Alert>{error}</Alert> : null}
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>Cancelar</Button>
        {source.ready ? <Button variant="primary" loading={create.isPending} onClick={submit}>Registrar venta</Button> : null}
      </div>
    </Modal>
  );
}

/** «Registrar venta» desde el chat. */
export function SaleDialog({ c, onClose }: { c: Conversation; onClose: () => void }) {
  const options = useSaleOptions(c.id, true);
  const [assigning, setAssigning] = useState(false);
  const data = options.data;

  // El departamento se asigna dentro de esta misma ventana y se vuelve al formulario (V24)
  if (assigning) {
    return (
      <Modal title="Asignar departamento" onClose={onClose}>
        <QueueAssignForm c={c} onDone={() => { setAssigning(false); void options.refetch(); }} onCancel={() => setAssigning(false)} />
      </Modal>
    );
  }

  const currency = data?.currency ?? 'USD';
  return (
    <SaleForm
      onClose={onClose}
      source={{
        loading: options.isPending,
        error: options.isError ? friendlyError(options.error, 'No se pudo cargar el catálogo del departamento') : undefined,
        blocked: data?.blocked ? (
          <>
            <Alert>{BLOCKED[data.blocked]}{data.blocked === 'no_queue' && !c.can.set_queue ? ' Pídele a un administrador que le asigne un departamento a esta conversación.' : ''}</Alert>
            {data.blocked === 'no_queue' && c.can.set_queue ? <div><Button variant="primary" onClick={() => setAssigning(true)}>Asignar departamento</Button></div> : null}
          </>
        ) : null,
        ready: !!data && !data.blocked,
        currency,
        products: data?.products ?? [],
        canNegotiate: data?.can_negotiate ?? false,
        summary: <p className="text-[12.5px] text-muted">Cliente: <b>{c.contact.name}</b> · Departamento: <b>{data?.queue?.name}</b> · Moneda: <b>{currency}</b></p>,
        origin: { conversation_id: c.id },
      }}
    />
  );
}

const CONTACT_BLOCKED: Record<NonNullable<ContactSaleOptions['blocked']>, string> = {
  no_products: 'Ningún departamento tiene productos o servicios activos. Un administrador puede agregarlos en Departamentos.',
  no_seller: 'Este contacto no tiene responsable y tú no formas parte del equipo de la empresa. Asigna un responsable al contacto antes de registrar la venta.',
};

/**
 * «Registrar venta» desde un contacto (ADR-85). Si tiene una conversación abierta en la que se puede vender, se usa el formulario del chat; si no, se elige el
 * departamento (de ahí salen el catálogo y la moneda de la empresa) y la venta queda sin conversación. Vendedor: el responsable del contacto o quien registra.
 */
export function ContactSaleDialog({ contactId, onClose }: { contactId: string; onClose: () => void }) {
  const options = useContactSaleOptions(contactId);
  const data = options.data;
  const conversationId = data?.conversation_id ?? null;
  const conversation = useQuery({ queryKey: ['conversation', conversationId], enabled: !!conversationId, retry: false, queryFn: () => api<Conversation>(`/conversations/${conversationId}`) });
  const [chosenQueue, setQueueId] = useState('');

  if (conversationId && conversation.data) return <SaleDialog c={conversation.data} onClose={onClose} />;

  const departments = data?.departments ?? [];
  // Con un solo departamento no hay nada que elegir
  const department = departments.length === 1 ? departments[0] : departments.find((d) => d.id === chosenQueue);
  const currency = data?.currency ?? 'USD';
  const failed = options.isError ? options.error : conversation.isError ? conversation.error : null;
  return (
    <SaleForm
      onClose={onClose}
      source={{
        loading: options.isPending || (!!conversationId && conversation.isPending),
        error: failed ? friendlyError(failed, 'No se pudo cargar el catálogo') : undefined,
        blocked: data?.blocked && !conversationId ? <Alert>{CONTACT_BLOCKED[data.blocked]}</Alert> : null,
        ready: !!data && !data.blocked && !conversationId,
        currency,
        products: department?.products ?? [],
        canNegotiate: data?.can_negotiate ?? false,
        summary: (
          <p className="text-[12.5px] text-muted">Cliente: <b>{data?.contact.name}</b> · Vendedor: <b>{data?.seller ? personName(data.seller.name) : '—'}</b> · Moneda: <b>{currency}</b></p>
        ),
        picker: (
          <Field label="Departamento" hint="De él salen los productos. La venta queda registrada sin conversación.">
            {(f) => (
              <select {...f} value={department?.id ?? ''} onChange={(e) => setQueueId(e.target.value)} className={selectCls}>
                <option value="">Elige uno…</option>
                {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
            )}
          </Field>
        ),
        origin: department && data ? { contact_id: data.contact.id, queue_id: department.id } : null,
      }}
    />
  );
}
