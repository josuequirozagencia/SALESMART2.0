import { NavLink } from 'react-router-dom';
import { useSession } from '../../lib/session';
import { PAGE_TITLE } from '../../ui/PageHeader';
import { managesCompany } from './navGroups';

const tab = ({ isActive }: { isActive: boolean }): string => `-mb-px inline-flex items-center gap-2 border-b-2 px-3 py-2 text-[13.5px] font-semibold ${isActive ? 'border-accent text-fg' : 'border-transparent text-muted hover:text-fg'}`;

/** Encabezado y pestañas de Configuración (las secciones nuevas se añaden aquí). */
export function SettingsNav() {
  const { state } = useSession();
  // «Empresa» (V25): para quien mira la empresa como administrador (también agencia, soporte y «Ver como»); el servidor decide si puede editar
  const me = state.status === 'authed' ? state.me : null;
  const company = me !== null && managesCompany(me);
  return (
    <div className="grid gap-3">
      <h1 className={PAGE_TITLE}>Configuración</h1>
      <nav aria-label="Secciones de configuración" className="flex flex-wrap gap-1 border-b border-line">
        {company ? <NavLink to="/settings/company" className={tab}>Empresa</NavLink> : null}
        {company ? <NavLink to="/settings/billing" className={tab}>Plan y pagos</NavLink> : null}
        {company ? <NavLink to="/settings/payment" className={tab}>Suscripción y pago</NavLink> : null}
        <NavLink to="/settings/fields" className={tab}>Campos personalizados</NavLink>
        <NavLink to="/settings/tags" className={tab}>Etiquetas</NavLink>
        <NavLink to="/settings/attribution" className={tab}>Atribución de Meta</NavLink>
        <NavLink to="/settings/meta" className={tab}>API de Conversiones</NavLink>
        <NavLink to="/settings/ghl" className={tab}>GoHighLevel</NavLink>
        <NavLink to="/settings/calendar" className={tab}>Google Calendar</NavLink>
        {company ? <NavLink to="/settings/appointments" className={tab}>Citas</NavLink> : null}
        <NavLink to="/settings/knowledge" className={tab}>Conocimiento</NavLink>
        <NavLink to="/settings/credits" className={tab}>Créditos IA</NavLink>
        <NavLink to="/settings/connections" className={tab}>Conexiones</NavLink>
        {company ? <NavLink to="/settings/templates" className={tab}>Plantillas</NavLink> : null}
        <NavLink to="/settings/sla" className={tab}>SLA y horario</NavLink>
        <NavLink to="/settings/quick-replies" className={tab}>Respuestas rápidas</NavLink>
        <NavLink to="/settings/notifications" className={tab}>Notificaciones</NavLink>
        <NavLink to="/settings/appearance" className={tab}>Apariencia</NavLink>
      </nav>
    </div>
  );
}
