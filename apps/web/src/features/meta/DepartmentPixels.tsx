import { useState } from 'react';
import { Alert } from '../../ui/controls';
import { metaReason } from './metaText';
import { useAssignDepartment, type MetaBranches } from './useMeta';

/** Qué pixel usa cada departamento. Con una sola sucursal no hay nada que elegir y no se muestra. */
export function DepartmentPixels({ data }: { data: MetaBranches }) {
  const assign = useAssignDepartment();
  const [error, setError] = useState<string>();
  const options = data.branches.filter((b) => b.status === 'active');
  if (data.branches.length < 2 || data.departments.length === 0) return null;
  return (
    <section aria-label="Pixel de cada departamento" className="grid gap-3 rounded-2xl border border-line bg-surface p-4">
      <div>
        <b className="text-[15px]">Pixel de cada departamento</b>
        <p className="text-[12.5px] text-muted">Elige a qué pixel van los registros de formularios web de cada departamento. Las ventas y los Lead de chats no dependen de esto: van a la cuenta del número por el que entró el anuncio.</p>
      </div>
      <ul className="grid gap-2">
        {data.departments.map((d) => (
          <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line px-3 py-2 text-[13.5px]">
            <span className="font-semibold">{d.name}</span>
            <select
              aria-label={`Pixel de ${d.name}`}
              value={d.branch_id ?? ''}
              disabled={assign.isPending}
              onChange={(e) => { setError(undefined); assign.mutate({ id: d.id, branchId: e.target.value }, { onError: (err) => setError(metaReason(err, 'No se pudo cambiar el pixel del departamento')) }); }}
              className="max-w-full rounded-[10px] border border-line bg-surface px-3 py-2 text-[13.5px] text-fg"
            >
              {options.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </li>
        ))}
      </ul>
      {error ? <Alert>{error}</Alert> : null}
    </section>
  );
}
