import type { Channel } from '../../lib/types';
import { Button } from '../../ui/controls';
import { Modal } from '../../ui/Modal';
import { TemplatesPanel } from '../templates/TemplatesPanel';

/** Las plantillas de una conexión oficial, desde su tarjeta (M5.6a, ADR-50). Es el mismo panel de Configuración › Plantillas. */
export function TemplatesDialog({ channel, onClose }: { channel: Channel; onClose: () => void }) {
  return (
    <Modal title={`Plantillas de ${channel.name}`} onClose={onClose} wide>
      <p className="text-[13px] text-muted">Meta revisa y aprueba cada plantilla; aquí puedes crearlas, sincronizarlas y ver su estado. Se actualizan solas cada 30 minutos.</p>
      <TemplatesPanel channelId={channel.id} channelName={channel.name} connected={channel.status === 'active'} />
      <div className="flex justify-end"><Button onClick={onClose}>Cerrar</Button></div>
    </Modal>
  );
}
