import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { Alert, Button, Field, Input } from '../../ui/controls';
import { Pill } from '../../ui/Pill';
import { metaReason, PROVIDER_LABEL } from './metaText';
import { useClearMessaging, useMetaBranches, useSetMessaging, type MetaBranch, type MetaConnection } from './useMeta';

const SMALL = '!px-3 !py-1.5 !text-[12.5px]';

function NumberRow({ connection: c, branches }: { connection: MetaConnection; branches: MetaBranch[] }) {
  const save = useSetMessaging();
  const clear = useClearMessaging();
  const options = branches.filter((b) => b.status === 'active');
  const [branch, setBranch] = useState(c.branch_id ?? '');
  const [waba, setWaba] = useState(c.waba_id ?? '');
  const [wabaError, setWabaError] = useState<string>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const submit = (): void => {
    setError(undefined);
    setNotice(undefined);
    const value = waba.trim();
    if (c.waba_editable && !/^\d{5,30}$/.test(value)) return setWabaError('El identificador de la cuenta son solo dígitos');
    setWabaError(undefined);
    const chosen = options.find((b) => b.id === branch);
    save.mutate(
      { id: c.id, input: { branch_id: chosen && !chosen.is_default ? chosen.id : null, ...(c.waba_editable ? { waba_id: value } : {}) } },
      { onSuccess: () => setNotice('Listo: este número envía sus eventos a su propia cuenta.'), onError: (e) => setError(metaReason(e, 'No se pudo obtener el dataset de mensajes')) },
    );
  };

  return (
    <li aria-label={c.name} className="grid gap-2 rounded-xl border border-line p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex flex-wrap items-center gap-2 text-[13.5px]"><b>{c.name}</b><span className="text-muted">{PROVIDER_LABEL[c.provider] ?? c.provider}</span></span>
        {c.error ? <Pill kind="crit">Requiere atención</Pill> : c.messaging_dataset_id ? <Pill kind="ok">Cuenta propia</Pill> : <Pill kind="muted">Usa la de la empresa</Pill>}
      </div>
      <div className="grid items-start gap-3 sm:grid-cols-2">
        {c.waba_editable ? (
          <Field label="Cuenta de WhatsApp Business (ID)" error={wabaError}>{(f) => <Input {...f} inputMode="numeric" value={waba} onChange={(e) => setWaba(e.target.value)} />}</Field>
        ) : (
          <p className="text-[12.5px]"><span className="text-muted">Cuenta de WhatsApp Business</span><br /><span className="font-mono">{c.waba_id ?? 'sin cuenta'}</span></p>
        )}
        {options.length > 1 ? (
          <Field label="Sucursal (con qué token se envía)">
            {(f) => (
              <select {...f} value={branch} onChange={(e) => setBranch(e.target.value)} className="w-full rounded-[10px] border border-line bg-surface px-3 py-[9px] text-[13.5px] text-fg">
                {options.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            )}
          </Field>
        ) : null}
      </div>
      {c.messaging_dataset_id ? <p className="text-[12.5px] text-muted">Dataset de mensajes: <span className="font-mono">{c.messaging_dataset_id}</span></p> : null}
      {c.error ? <p className="text-[12.5px] text-crit">{c.error}</p> : null}
      {error ? <Alert>{error}</Alert> : null}
      {notice ? <Alert kind="ok">{notice}</Alert> : null}
      <div className="flex flex-wrap justify-end gap-2">
        {c.messaging_dataset_id ? <Button className={SMALL} aria-label={`Usar la cuenta de la empresa en ${c.name}`} loading={clear.isPending} onClick={() => { setError(undefined); setNotice(undefined); clear.mutate(c.id, { onSuccess: () => setWaba(c.waba_editable ? '' : waba), onError: (e) => setError(metaReason(e, 'No se pudo cambiar')) }); }}>Usar la de la empresa</Button> : null}
        <Button className={SMALL} variant="primary" aria-label={`Guardar la mensajería de ${c.name}`} loading={save.isPending} onClick={submit}>{c.messaging_dataset_id ? 'Guardar' : 'Obtener dataset de mensajes'}</Button>
      </div>
    </li>
  );
}

/** Configuración › Conexiones: a qué cuenta de WhatsApp Business envía Meta los eventos de cada número (ADR-90). Sin conexión con Meta o sin permiso, no aparece. */
export function NumberMessaging() {
  const q = useMetaBranches();
  const { hash } = useLocation();
  const data = q.data;
  const ready = !!data?.configured && (data.connections?.length ?? 0) > 0;
  useEffect(() => {
    if (ready && hash === '#mensajeria') document.getElementById('mensajeria')?.scrollIntoView?.();
  }, [ready, hash]);
  if (!data || !ready) return null;
  return (
    <section id="mensajeria" aria-label="Mensajería de Meta por número" className="grid gap-3 rounded-2xl border border-line bg-surface p-4">
      <div>
        <b className="text-[15px]">Mensajería de Meta por número</b>
        <p className="text-[12.5px] text-muted">Meta solo acepta los eventos de un chat en la cuenta de WhatsApp Business vinculada a la página de su anuncio. Si tus anuncios salen de páginas distintas, pon en cada número su cuenta.</p>
      </div>
      <ul className="grid gap-2">{data.connections.map((c) => <NumberRow key={`${c.id}:${c.messaging_dataset_id}:${c.branch_id}`} connection={c} branches={data.branches} />)}</ul>
    </section>
  );
}
