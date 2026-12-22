import { useState } from 'react';
import { Alert, Button, Field, Input } from '../../ui/controls';
import { Modal } from '../../ui/Modal';
import { metaReason } from './metaText';
import { useCreateBranch, useUpdateBranch, type MetaBranch } from './useMeta';

interface Errors { name?: string; dataset?: string; token?: string; code?: string }

function validate(v: { name: string; dataset: string; token: string; code: string }, needsToken: boolean): Errors {
  const e: Errors = {};
  if (v.name.trim() === '') e.name = 'Escribe el nombre de la sucursal';
  if (!/^\d{5,30}$/.test(v.dataset.trim())) e.dataset = 'El identificador del dataset son solo dígitos';
  if (needsToken && v.token.trim() === '') e.token = 'Pega el token de acceso del dataset';
  else if (v.token.trim() !== '' && (v.token.trim().length < 20 || /\s/.test(v.token.trim()))) e.token = 'El token no parece válido (sin espacios, al menos 20 caracteres)';
  if (v.code.trim() !== '' && !/^[A-Za-z0-9_-]{1,40}$/.test(v.code.trim())) e.code = 'Solo letras, números, guion y guion bajo';
  return e;
}

/** «Agregar sucursal»: nombre, pixel y token. Meta comprueba el token antes de guardarlo. */
export function NewBranchDialog({ onClose }: { onClose: () => void }) {
  const create = useCreateBranch();
  const [v, setV] = useState({ name: '', dataset: '', token: '', code: '' });
  const [errors, setErrors] = useState<Errors>({});
  const [error, setError] = useState<string>();
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) => setV((x) => ({ ...x, [k]: e.target.value }));
  const submit = (): void => {
    const found = validate(v, true);
    setErrors(found);
    setError(undefined);
    if (Object.keys(found).length > 0) return;
    create.mutate(
      { name: v.name.trim(), dataset_id: v.dataset.trim(), access_token: v.token.trim(), test_event_code: v.code.trim() || null },
      { onSuccess: onClose, onError: (e) => setError(metaReason(e, 'No se pudo agregar la sucursal')) },
    );
  };
  return (
    <Modal title="Agregar sucursal" onClose={onClose} wide>
      <p className="text-[12.5px] text-muted">La mensajería de sus números se configura después, en Conexiones.</p>
      <Field label="Nombre de la sucursal" error={errors.name}>{(f) => <Input {...f} value={v.name} maxLength={60} onChange={set('name')} placeholder="Sucursal Mall Plaza" />}</Field>
      <Field label="Identificador del dataset (pixel)" error={errors.dataset}>{(f) => <Input {...f} inputMode="numeric" value={v.dataset} onChange={set('dataset')} />}</Field>
      <Field label="Token de acceso" error={errors.token} hint="Se guarda cifrado y no se vuelve a mostrar.">{(f) => <Input {...f} type="password" autoComplete="off" value={v.token} onChange={set('token')} />}</Field>
      <Field label="Código de «Eventos de prueba» (opcional)" error={errors.code}>{(f) => <Input {...f} value={v.code} maxLength={40} onChange={set('code')} />}</Field>
      {error ? <Alert>{error}</Alert> : null}
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>Cancelar</Button>
        <Button variant="primary" loading={create.isPending} onClick={submit}>Agregar sucursal</Button>
      </div>
    </Modal>
  );
}

/** El pixel y el token de una sucursal que no es la por omisión (esa usa los de la empresa). */
export function BranchPixelForm({ branch }: { branch: MetaBranch }) {
  const update = useUpdateBranch();
  const [v, setV] = useState({ name: branch.name, dataset: branch.dataset_id ?? '', token: '', code: branch.test_event_code ?? '' });
  const [errors, setErrors] = useState<Errors>({});
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) => setV((x) => ({ ...x, [k]: e.target.value }));
  const submit = (): void => {
    const changedDataset = v.dataset.trim() !== (branch.dataset_id ?? '');
    const found = validate(v, changedDataset || !branch.token_last4);
    setErrors(found);
    setError(undefined);
    setSaved(false);
    if (Object.keys(found).length > 0) return;
    update.mutate(
      { id: branch.id, input: { dataset_id: v.dataset.trim(), ...(v.token.trim() ? { access_token: v.token.trim() } : {}), test_event_code: v.code.trim() || null } },
      { onSuccess: () => { setV((x) => ({ ...x, token: '' })); setSaved(true); }, onError: (e) => setError(metaReason(e, 'No se pudo guardar el pixel')) },
    );
  };
  return (
    <div className="grid gap-3">
      <b className="text-[13.5px]">Pixel de esta sucursal</b>
      {branch.token_last4 ? <p className="text-[12.5px] text-muted">Token guardado: <span className="font-mono">••••{branch.token_last4}</span></p> : null}
      <div className="grid items-start gap-3 sm:grid-cols-2">
        <Field label="Identificador del dataset (pixel)" error={errors.dataset}>{(f) => <Input {...f} inputMode="numeric" value={v.dataset} onChange={set('dataset')} />}</Field>
        <Field label="Token de acceso (déjalo vacío para conservar el guardado)" error={errors.token}>{(f) => <Input {...f} type="password" autoComplete="off" value={v.token} onChange={set('token')} />}</Field>
        <Field label="Código de «Eventos de prueba» (opcional)" error={errors.code}>{(f) => <Input {...f} value={v.code} maxLength={40} onChange={set('code')} />}</Field>
      </div>
      {error ? <Alert>{error}</Alert> : null}
      {saved ? <Alert kind="ok">Cambios guardados.</Alert> : null}
      <div className="flex justify-end"><Button variant="primary" loading={update.isPending} onClick={submit}>Guardar pixel</Button></div>
    </div>
  );
}
