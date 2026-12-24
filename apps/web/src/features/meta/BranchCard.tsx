import { useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Alert, Button, Input } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { Menu, type MenuItem } from '../../ui/Menu';
import { Pill } from '../../ui/Pill';
import { BranchPixelForm } from './BranchDialog';
import { branchProblem, checkedAt, messagingSummary, metaReason, PROVIDER_LABEL } from './metaText';
import { useTestBranch, useUpdateBranch, type MetaBranch, type MetaConnection } from './useMeta';

const SMALL = '!px-3 !py-1.5 !text-[12.5px]';

/** Los números que mandan su mensajería con el token de esta sucursal. Solo lectura: se editan en Conexiones, para que haya un único lugar donde cambiarlos. */
function BranchNumbers({ branch, connections, companyDataset }: { branch: MetaBranch; connections: MetaConnection[]; companyDataset: string | null }) {
  const mine = connections.filter((c) => c.branch_id === branch.id);
  return (
    <div className="grid gap-2">
      <b className="text-[13.5px]">Mensajería de sus números</b>
      {branch.is_default ? <p className="text-[12.5px] text-muted">Los números sin dataset propio envían a {companyDataset ? <>el dataset de mensajes de la empresa (<span className="font-mono">{companyDataset}</span>)</> : 'el pixel de la empresa'}.</p> : null}
      {mine.length === 0 ? <p className="text-[12.5px] text-muted">Ningún número envía con el token de esta sucursal.</p> : (
        <ul aria-label={`Números de ${branch.name}`} className="grid gap-1.5">
          {mine.map((c) => (
            <li key={c.id} className="grid gap-0.5 rounded-xl bg-surface2 px-3 py-2 text-[12.5px]">
              <span className="flex flex-wrap items-center gap-x-2"><b>{c.name}</b><span className="text-muted">{PROVIDER_LABEL[c.provider] ?? c.provider}</span></span>
              <span className="text-muted [overflow-wrap:anywhere]">
                {c.waba_id ? <>Cuenta <span className="font-mono">{c.waba_id}</span> · </> : null}
                {c.messaging_dataset_id ? <>dataset de mensajes <span className="font-mono">{c.messaging_dataset_id}</span></> : 'sin dataset propio'}
              </span>
              {c.error ? <span className="text-crit">{c.error}</span> : null}
            </li>
          ))}
        </ul>
      )}
      <Link to="/settings/connections#mensajeria" className="justify-self-start text-[12.5px] font-semibold text-accent underline-offset-2 hover:underline">Cambiar en Conexiones</Link>
    </div>
  );
}

/** Una sucursal: estado, pixel y mensajería en una línea, «Probar» y, al desplegarla, su detalle. */
export function BranchCard({ branch, connections, companyDataset, initiallyOpen, children }: { branch: MetaBranch; connections: MetaConnection[]; companyDataset: string | null; initiallyOpen: boolean; children?: ReactNode }) {
  const test = useTestBranch();
  const update = useUpdateBranch();
  const [open, setOpen] = useState(initiallyOpen);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  const panel = useId();
  const problem = branchProblem(branch, connections);
  const off = branch.status === 'inactive';
  const unsent = branch.events.attention > 0;
  const dot = off ? 'bg-muted' : problem ? 'bg-crit' : unsent ? 'bg-warn' : 'bg-ok';
  const state = off ? 'Desactivada' : problem ? 'Requiere atención' : unsent ? 'Con eventos sin enviar' : 'Conectada';

  const change = (input: { name?: string; status?: 'active' | 'inactive' }, done?: () => void): void => {
    setError(undefined);
    update.mutate({ id: branch.id, input }, { ...(done ? { onSuccess: done } : {}), onError: (e) => setError(metaReason(e, 'No se pudo cambiar la sucursal')) });
  };
  const items: MenuItem[] = [
    { label: 'Renombrar', onSelect: () => setRenaming(branch.name) },
    ...(branch.is_default ? [] : [{ label: off ? 'Activar' : 'Desactivar', danger: !off, onSelect: () => change({ status: off ? 'active' : 'inactive' }) }]),
  ];

  return (
    <li aria-label={branch.name} className="grid gap-3 rounded-2xl border border-line bg-surface p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="grid min-w-0 gap-1">
          <span className="flex flex-wrap items-center gap-2">
            <span role="img" aria-label={state} title={state} className={`h-2.5 w-2.5 shrink-0 rounded-full ${dot}`} />
            <b className="text-[15px]">{branch.name}</b>
            {branch.is_default ? <Pill kind="accent">Por omisión</Pill> : null}
            {off ? <Pill kind="muted">Desactivada</Pill> : branch.last_error ? <Pill kind="crit">Requiere reconectar</Pill> : problem ? <Pill kind="crit">Revisa sus números</Pill> : null}
            {branch.departments > 0 ? <Pill kind="info">{branch.departments} {branch.departments === 1 ? 'departamento' : 'departamentos'}</Pill> : null}
          </span>
          <span className="text-[12.5px] text-muted [overflow-wrap:anywhere]">
            {branch.dataset_id ? `Pixel ${branch.dataset_id}` : 'Sin pixel'} · {messagingSummary(branch, connections, companyDataset)}
            {branch.events.attention > 0 ? ` · ${branch.events.attention} evento(s) sin enviar` : problem && branch.events.pending > 0 ? ' · eventos en espera' : branch.last_event_at ? ` · último evento aceptado ${checkedAt(branch.last_event_at)}` : branch.last_check_at ? ` · token comprobado ${checkedAt(branch.last_check_at)}` : ''}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <Button className={SMALL} aria-label={`Probar ${branch.name}`} loading={test.isPending} onClick={() => { setError(undefined); test.reset(); test.mutate(branch.id, { onError: (e) => setError(metaReason(e, 'No se pudo comprobar')) }); }}>
            <Icon name="plug" size={15} /> Probar
          </Button>
          <Menu label={`Más acciones de ${branch.name}`} items={items}><Icon name="more" size={16} /></Menu>
        </div>
      </div>
      {problem ? <Alert>{problem}</Alert> : null}
      {renaming !== null ? (
        <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (renaming.trim()) change({ name: renaming.trim() }, () => setRenaming(null)); }}>
          <div className="min-w-[200px] flex-1"><Input aria-label="Nuevo nombre de la sucursal" value={renaming} maxLength={60} autoFocus onChange={(e) => setRenaming(e.target.value)} /></div>
          <Button type="submit" variant="primary" className={SMALL} loading={update.isPending}>Guardar nombre</Button>
          <Button className={SMALL} onClick={() => setRenaming(null)}>Cancelar</Button>
        </form>
      ) : null}
      {test.data ? (
        <Alert kind={test.data.ok ? 'ok' : 'error'}>
          {test.data.checks.map((c) => <span key={c.label} className="block">{c.ok ? '✓' : '✗'} {c.label}{c.detail ? `: ${c.detail}` : ''}</span>)}
        </Alert>
      ) : null}
      {error ? <Alert>{error}</Alert> : null}
      <button type="button" aria-expanded={open} aria-controls={open ? panel : undefined} onClick={() => setOpen((v) => !v)} className="inline-flex min-h-11 items-center gap-1 justify-self-start text-[12.5px] font-semibold text-accent sm:min-h-0">
        <svg aria-hidden="true" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={open ? 'rotate-180' : ''}><path d="m6 9 6 6 6-6" /></svg>
        {open ? 'Ocultar el detalle' : 'Ver pixel y mensajería de esta sucursal'}
      </button>
      {open ? (
        <div id={panel} className="grid gap-4 border-t border-line pt-3">
          {children ?? <BranchPixelForm branch={branch} />}
          <BranchNumbers branch={branch} connections={connections} companyDataset={companyDataset} />
        </div>
      ) : null}
    </li>
  );
}
