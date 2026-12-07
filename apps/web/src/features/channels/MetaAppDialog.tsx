import { useState, type FormEvent } from 'react';
import { friendlyError } from '../../lib/errors';
import { shortDateTime } from '../../lib/format';
import type { Channel, MetaApp } from '../../lib/types';
import { Alert, Button, Field, Input, PasswordInput, Spinner } from '../../ui/controls';
import { CopyField } from '../../ui/CopyField';
import { Modal } from '../../ui/Modal';
import { Pill } from '../../ui/Pill';
import { useMetaApp, useMetaAppActions } from './useMetaApp';

const APP_ID = /^[0-9]{5,25}$/;
const SECRET = /^[\x21-\x7E]{16,200}$/;
const SMALL = '!px-3 !py-2 !text-[12.5px]';
export const META_APP_TITLE = 'App de Meta de tu empresa';

/** La dirección completa para pegar en Meta; si el servidor no conoce su dirección pública, la de esta misma página. */
const webhookUrl = (a: MetaApp): string => a.webhook_url ?? `${window.location.origin}${a.webhook_path}`;

/**
 * Configuración › Conexiones › WhatsApp oficial (ADR-80): la app de Meta PROPIA de la empresa. Solo hace falta si la empresa usa su propia app; sin ella, los avisos llegan por la app de la
 * plataforma como siempre. El App Secret se pega, se comprueba contra Meta y no se vuelve a mostrar; la dirección y el token de verificación se copian de aquí a Meta.
 */
export function MetaAppDialog({ channels, onClose }: { channels: readonly Channel[]; onClose: () => void }) {
  const q = useMetaApp();
  return (
    <Modal title={META_APP_TITLE} onClose={onClose} wide>
      <p className="text-[13px] text-muted">Solo hace falta si tu empresa usa <b className="text-fg">su propia app de Meta</b> para WhatsApp. Si no la tienes, no cambies nada.</p>
      {q.isPending ? <div className="grid place-items-center py-6 text-muted"><Spinner label="Cargando la app" /></div> : null}
      {q.isError ? <Alert>{friendlyError(q.error, 'No pudimos cargar la app de Meta.')} <Button variant="link" onClick={() => void q.refetch()}>Reintentar</Button></Alert> : null}
      {q.isSuccess ? <Content app={q.data.app} vaultOk={q.data.vault.available} channels={channels} /> : null}
      <div className="flex justify-end"><Button className={SMALL} onClick={onClose}>Cerrar</Button></div>
    </Modal>
  );
}

function Content({ app, vaultOk, channels }: { app: MetaApp | null; vaultOk: boolean; channels: readonly Channel[] }) {
  const { save, regenerate, remove } = useMetaAppActions();
  const [appId, setAppId] = useState(app?.app_id ?? '');
  const [secret, setSecret] = useState('');
  const [errors, setErrors] = useState<{ id?: string; secret?: string }>({});
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [confirm, setConfirm] = useState<'regenerate' | 'remove' | null>(null);

  const fail = (fallback: string) => (e: unknown): void => { setConfirm(null); setError(friendlyError(e, fallback)); };
  const reset = (): void => { setError(undefined); setNotice(undefined); };

  function submit(e: FormEvent) {
    e.preventDefault();
    const id = appId.trim(), s = secret.trim();
    const next: typeof errors = {};
    if (!APP_ID.test(id)) next.id = 'Son solo dígitos. Cópialo del panel de tu app';
    if (!SECRET.test(s)) next.secret = 'Pega el App Secret completo, sin espacios';
    setErrors(next);
    if (next.id || next.secret) return;
    reset();
    save.mutate({ app_id: id, app_secret: s }, { onSuccess: () => { setSecret(''); setNotice('App guardada. Meta aceptó el App ID y el App Secret.'); }, onError: fail('No pudimos guardar la app.') });
  }

  const wabas = [...new Set(channels.map((c) => c.waba_id))];

  return (
    <div className="grid gap-4">
      {!vaultOk ? <Alert kind="info">Por ahora no se pueden guardar conexiones: la plataforma aún no tiene configurado el cifrado de credenciales. Avisa a soporte.</Alert> : null}
      {app ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] bg-surface2 px-3 py-2 text-[12.5px]">
          <span><b>{app.app_name ?? 'App sin nombre'}</b> · App ID <span className="font-mono">{app.app_id}</span> · App Secret <span className="font-mono">{app.app_secret_last4 ? `••••${app.app_secret_last4}` : 'sin guardar'}</span></span>
          {app.verified_at ? <Pill kind="ok">Verificada por Meta el {shortDateTime(app.verified_at)}</Pill> : <Pill kind="warn">Meta aún no la verifica</Pill>}
        </div>
      ) : null}

      <form onSubmit={submit} noValidate className="grid gap-3" aria-label="Credenciales de la app de Meta">
        <Field label="App ID" error={errors.id} hint="En developers.facebook.com: tu app › Configuración de la app › Básica." required>
          {(p) => <Input {...p} value={appId} onChange={(e) => setAppId(e.target.value)} inputMode="numeric" autoComplete="off" />}
        </Field>
        <Field label={app ? 'App Secret (pégalo de nuevo para guardar cambios)' : 'App Secret'} error={errors.secret} hint="Se comprueba con Meta, se guarda cifrado y no se vuelve a mostrar." required>
          {(p) => <PasswordInput {...p} value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="new-password" spellCheck={false} />}
        </Field>
        {error ? <Alert>{error}</Alert> : null}
        {notice ? <Alert kind="ok">{notice}</Alert> : null}
        <div className="flex justify-end"><Button type="submit" variant="primary" className={SMALL} loading={save.isPending} disabled={!vaultOk}>{app ? 'Guardar cambios' : 'Guardar app'}</Button></div>
      </form>

      {app ? (
        <section aria-label="Datos para pegar en Meta" className="grid gap-3 border-t border-line pt-3">
          <h3 className="text-[14px] font-bold">Datos para pegar en Meta</h3>
          <CopyField label="URL de devolución de llamada" value={webhookUrl(app)} />
          {app.verify_token ? <CopyField label="Token de verificación" value={app.verify_token} /> : <Alert>No se pueden leer las credenciales guardadas. Vuelve a pegar el App Secret.</Alert>}
          {confirm === 'regenerate' ? (
            <div className="grid gap-2 text-[12.5px]">
              <span>El token actual dejará de servir: después tendrás que pegar el nuevo en Meta y pulsar «Verificar y guardar».</span>
              <div className="flex flex-wrap gap-2">
                <Button variant="danger" className={SMALL} loading={regenerate.isPending} onClick={() => { reset(); regenerate.mutate(undefined, { onSuccess: () => { setConfirm(null); setNotice('Token nuevo generado. Actualízalo en Meta.'); }, onError: fail('No pudimos generar otro token.') }); }}>Sí, generar otro token</Button>
                <Button className={SMALL} onClick={() => setConfirm(null)}>No</Button>
              </div>
            </div>
          ) : (
            <div><Button className={SMALL} onClick={() => setConfirm('regenerate')} disabled={!vaultOk}>Generar otro token</Button></div>
          )}

          <h3 className="text-[14px] font-bold">Pasos en Meta</h3>
          <ol aria-label="Pasos en Meta" className="grid list-decimal gap-2 pl-5 text-[12.5px]">
            <li>En developers.facebook.com abre tu app › WhatsApp › Configuración › Webhook. Pega la URL y el token de arriba y pulsa «Verificar y guardar».</li>
            <li>En esa misma pantalla, suscribe el campo <b>messages</b>. Las plantillas no necesitan aviso: Sales Smart las sincroniza solo.</li>
            <li>
              Suscribe tu cuenta de WhatsApp Business a la app, una vez por cada cuenta. En el Explorador de la API Graph elige tu app y un token con el permiso <b>whatsapp_business_management</b>, y envía un <b>POST</b> a la ruta de abajo. La respuesta debe ser <span className="font-mono">{'{"success": true}'}</span>. Sin este paso Meta no envía los mensajes, aunque la URL quede verificada.
              <div className="mt-2 grid gap-2">
                {wabas.length > 0 ? wabas.map((w) => <CopyField key={w} label={`Ruta para la cuenta ${w}`} value={`${w}/subscribed_apps`} />) : <span className="font-mono">{'{ID-de-la-cuenta-de-WhatsApp}/subscribed_apps'}</span>}
              </div>
            </li>
            <li>Escribe a tu número desde otro teléfono: en su tarjeta, «Último aviso de Meta» debe actualizarse.</li>
            <li>
              Para que Meta siga entregando el <b>teléfono</b> de quien use un nombre de usuario, en Meta Business Suite › Configuración del negocio › Información del negocio deja activada la <b>agenda de contactos de WhatsApp</b>. Si aun así llega alguien sin teléfono, Sales Smart se lo pide con el botón «Compartir contacto»; también puedes crear una plantilla con ese botón en Configuración › Plantillas.
            </li>
          </ol>

          <div className="border-t border-line pt-3">
            {confirm === 'remove' ? (
              <div className="grid gap-2 text-[12.5px]">
                <span>Se borran las credenciales y esta dirección deja de recibir avisos. Tus números siguen conectados, pero solo les llegarán mensajes si su cuenta está suscrita a la app de la plataforma.</span>
                <div className="flex flex-wrap gap-2">
                  <Button variant="danger" className={SMALL} loading={remove.isPending} onClick={() => { reset(); remove.mutate(undefined, { onSuccess: () => { setConfirm(null); setAppId(''); setSecret(''); }, onError: fail('No pudimos quitar la app.') }); }}>Sí, quitar la app</Button>
                  <Button className={SMALL} onClick={() => setConfirm(null)}>No</Button>
                </div>
              </div>
            ) : (
              <Button variant="link" className="!text-[12.5px]" onClick={() => setConfirm('remove')}>Quitar la app</Button>
            )}
          </div>
        </section>
      ) : null}
    </div>
  );
}
