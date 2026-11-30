import { useState } from 'react';
import { friendlyError } from '../../lib/errors';
import type { ProductPhoto, QueueProduct } from '../../lib/types';
import { Alert, Button } from '../../ui/controls';
import { Modal } from '../../ui/Modal';
import { Pill } from '../../ui/Pill';
import { LibraryAssetPicker } from '../library/LibraryPicker';
import { useAssetThumb } from '../library/useLibrary';
import { useAllowAssetForAi, useSetProductPhotos, useUpdateProduct } from './useQueues';

const MAX_DESCRIPTION = 500;
const SMALL = '!px-3 !py-1.5 !text-[12.5px]';

const PROBLEM: Record<NonNullable<ProductPhoto['problem']>, string> = {
  archived: 'No disponible: está archivada en la biblioteca.',
  unscanned: 'No disponible: no pasó por el antivirus y la empresa lo exige.',
};

function PhotoThumb({ photo }: { photo: ProductPhoto }) {
  const thumb = useAssetThumb({ id: photo.asset_id, kind: 'image' }, photo.problem !== 'archived');
  if (thumb.data) return <img src={thumb.data.url} alt={`Vista previa de «${photo.name}»`} loading="lazy" className="size-14 shrink-0 rounded-lg object-cover" />;
  return <span aria-hidden="true" className="grid size-14 shrink-0 place-items-center rounded-lg bg-surface text-[11px] text-muted">Foto</span>;
}

/**
 * Descripción y fotos de un producto (V26, ADR-78). Las fotos se ELIGEN de la biblioteca y cada cambio se guarda al instante. Que la IA pueda enviar una foto se autoriza aparte y con
 * confirmación: nunca se activa al vincularla.
 */
export function ProductDetails({ queueId, product, maxPhotos }: { queueId: string; product: QueueProduct; maxPhotos: number }) {
  const update = useUpdateProduct(queueId);
  const setPhotos = useSetProductPhotos(queueId);
  const allow = useAllowAssetForAi(queueId);
  const [description, setDescription] = useState(product.description ?? '');
  const [picking, setPicking] = useState(false);
  const [confirming, setConfirming] = useState<ProductPhoto>();
  const [error, setError] = useState<string>();
  const [allowError, setAllowError] = useState<string>();
  const photos = product.photos;
  const ids = photos.map((p) => p.asset_id);
  const dirty = description.trim() !== (product.description ?? '');
  const busy = setPhotos.isPending;

  const saveDescription = (): void => {
    setError(undefined);
    update.mutate({ productId: product.id, input: { description: description.trim() === '' ? null : description.trim() } }, { onError: (e) => setError(friendlyError(e, 'No se pudo guardar la descripción')) });
  };
  const savePhotos = (assetIds: string[]): void => {
    setError(undefined);
    setPhotos.mutate({ productId: product.id, assetIds }, { onError: (e) => setError(friendlyError(e, 'No se pudieron guardar las fotos')) });
  };
  const move = (i: number, by: -1 | 1): void => {
    const next = [...ids];
    const [one] = next.splice(i, 1);
    next.splice(i + by, 0, one!);
    savePhotos(next);
  };

  return (
    <div role="group" aria-label={`Detalle de ${product.name}`} className="grid min-w-0 gap-3 border-t border-line pt-3">
      <label className="grid gap-1 text-[12.5px] font-semibold">
        Descripción (opcional)
        <textarea rows={3} maxLength={MAX_DESCRIPTION} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Qué es, qué incluye y para quién es" className="w-full rounded-[10px] border border-line bg-surface px-3 py-2 text-[14px] font-normal text-fg" />
      </label>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>{dirty ? <Button className={SMALL} loading={update.isPending} onClick={saveDescription}>Guardar descripción</Button> : null}</span>
        <span className="font-mono text-[11px] text-muted">{description.length}/{MAX_DESCRIPTION}</span>
      </div>

      <div className="grid gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[12.5px] font-semibold">Fotos (hasta {maxPhotos})</span>
          <Button className={SMALL} disabled={busy || photos.length >= maxPhotos} onClick={() => setPicking(true)}>Agregar foto</Button>
        </div>
        {photos.length === 0 ? <p className="text-[12px] text-muted">Sin fotos. Elígelas entre las imágenes de la biblioteca.</p> : (
          <ol aria-label={`Fotos de ${product.name}`} className="grid gap-1.5">
            {photos.map((ph, i) => (
              <li key={ph.asset_id} className="flex min-w-0 flex-wrap items-start gap-2 rounded-lg border border-line bg-surface2 p-2">
                <PhotoThumb photo={ph} />
                <div className="grid min-w-0 flex-1 basis-[150px] gap-1">
                  <b className="break-words text-[13px]">{ph.name}</b>
                  {ph.problem ? <p className="text-[12px] text-warn">{PROBLEM[ph.problem]}</p> : ph.usable_by_ai ? <span><Pill kind="ok">Disponible para la IA</Pill></span> : (
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="text-[12px] text-muted">Esta foto aún no está disponible para la IA.</span>
                      <Button className={SMALL} aria-label={`Permitir a la IA enviar ${ph.name}`} onClick={() => { setAllowError(undefined); setConfirming(ph); }}>Permitir a la IA</Button>
                    </span>
                  )}
                </div>
                <span className="flex gap-1.5">
                  <Button className={SMALL} disabled={busy || i === 0} aria-label={`Subir ${ph.name}`} onClick={() => move(i, -1)}>↑</Button>
                  <Button className={SMALL} disabled={busy || i === photos.length - 1} aria-label={`Bajar ${ph.name}`} onClick={() => move(i, 1)}>↓</Button>
                  <Button className={SMALL} disabled={busy} aria-label={`Quitar ${ph.name}`} onClick={() => savePhotos(ids.filter((x) => x !== ph.asset_id))}>Quitar</Button>
                </span>
              </li>
            ))}
          </ol>
        )}
        {photos.length > 1 ? <p className="text-[12px] text-muted">La primera es la principal.</p> : null}
      </div>
      {error ? <Alert>{error}</Alert> : null}

      {picking ? (
        <LibraryAssetPicker
          title={`Elegir una foto para ${product.name}`}
          kind="image"
          exclude={ids}
          onClose={() => setPicking(false)}
          onPick={(a) => { setPicking(false); savePhotos([...ids, a.id]); }}
        />
      ) : null}
      {confirming ? (
        <Modal title="Permitir a la IA" onClose={() => setConfirming(undefined)}>
          <p className="text-[13.5px]">¿Permitir que la IA envíe «{confirming.name}» a tus clientes? Revisa que no tenga datos privados. Vale para esta imagen en todos los productos que la usen; puedes quitar el permiso en la Biblioteca.</p>
          <p className="text-[12.5px] text-muted">El agente las envía solo si activas el envío de fotos en Agentes IA › Comportamiento.</p>
          {allowError ? <Alert>{allowError}</Alert> : null}
          <div className="flex justify-end gap-2">
            <Button onClick={() => setConfirming(undefined)}>Cancelar</Button>
            <Button variant="primary" loading={allow.isPending} onClick={() => allow.mutate(confirming.asset_id, { onSuccess: () => setConfirming(undefined), onError: (e) => setAllowError(friendlyError(e, 'No se pudo permitir')) })}>Sí, permitir</Button>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
