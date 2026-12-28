import { qualifiedLabel } from '../../lib/qualification';
import { QualifiedBadge } from './QualifiedBadge';
import { shortDate } from '../../lib/format';
import { dateTimeIn } from '../../lib/zone';
import { formatPhone } from '../../lib/phone';
import type { Consent, Contact, CustomField } from '../../lib/types';
import { useBreakpoint } from '../../ui/breakpoints';
import { ChannelBadge } from '../../ui/ChannelBadge';
import { Pill, type PillKind } from '../../ui/Pill';
import { TagBadges } from './AttributionSection';
import { customText, type ColumnDef } from './columns';
import type { SellAccess } from './contactActions';
import { ContactQuickActions, type ContactTab } from './ContactQuickActions';
import type { SortKey } from './useContacts';
import { followUpChip } from '../../lib/followUpChip';

const CONSENT: Record<Consent, [PillKind, string]> = { granted: ['ok', 'Con consentimiento'], revoked: ['crit', 'Sin consentimiento'], unknown: ['muted', 'Sin definir'] };

/** Fecha y hora en la zona de la empresa (con el año); sin zona conocida, la fecha corta de siempre. */
const when = (iso: string, timezone: string | undefined): string => (timezone ? dateTimeIn(iso, timezone) : shortDate(iso));

/** Columnas que se ordenan al pulsar su título: cada una con su orden «reciente primero» y su opuesto. */
const SORTABLE: Record<string, { desc: SortKey; asc: SortKey }> = { created_at: { desc: 'recent', asc: 'oldest' }, updated_at: { desc: 'updated', asc: 'updated_oldest' } };

function Cell({ c, col, field, timezone, onOpen }: { c: Contact; col: string; field: CustomField | undefined; timezone: string | undefined; onOpen: (c: Contact) => void }) {
  switch (col) {
    case 'name':
      return <button type="button" aria-label={`Abrir el contacto ${c.name}`} onClick={() => onOpen(c)} className="max-w-[260px] truncate text-left font-semibold text-accent hover:underline">{c.name}</button>;
    case 'phone': {
      const first = c.phones[0];
      return first ? <span>{formatPhone(first.e164)}{c.phones.length > 1 ? <span className="text-muted"> · +{c.phones.length - 1} más</span> : null}</span> : <span className="text-muted">—</span>;
    }
    case 'email':
      return c.email ? <span className="block max-w-[220px] truncate">{c.email}</span> : <span className="text-muted">—</span>;
    case 'company':
      return c.companies.length > 0 ? <span className="block max-w-[220px] truncate" title={c.companies.map((x) => x.name).join(', ')}>{c.companies.map((x) => x.name).join(', ')}</span> : <span className="text-muted">—</span>;
    case 'owner':
      return c.owner ? <span>{c.owner.name}</span> : <span className="text-muted">Sin asignar</span>;
    case 'source':
      return <span>{c.source}</span>;
    case 'channel':
      return <ChannelBadge channel={c.channel} />;
    case 'consent': {
      const [kind, label] = CONSENT[c.consent];
      return <Pill kind={kind}>{label}</Pill>;
    }
    case 'tags':
      return c.tags.length > 0 ? <TagBadges tags={c.tags} /> : <span className="text-muted">—</span>;
    case 'campaign':
      return c.attribution?.last_touch?.campaign ? <span className="block max-w-[200px] truncate">{c.attribution.last_touch.campaign}</span> : <span className="text-muted">—</span>;
    case 'qualification':
      return c.qualification ? (
        <span className="flex min-w-0 items-center gap-1.5 whitespace-nowrap">
          <QualifiedBadge q={c.qualification} />
          <span className="block max-w-[180px] truncate" title={qualifiedLabel(c.qualification)}>{c.qualification.interest}</span>
        </span>
      ) : <span className="text-muted">—</span>;
    case 'follow_up': {
      const f = c.follow_up;
      const chip = followUpChip(f);
      if (chip) return <span aria-label={chip.label} className="whitespace-nowrap"><Pill kind={chip.kind}>{chip.text}</Pill></span>;
      return f?.status === 'replied' ? <span className="whitespace-nowrap">Respondió al paso {f.step}</span> : <span className="text-muted">—</span>;
    }
    case 'created_at':
      return <span className="whitespace-nowrap">{when(c.created_at, timezone)}</span>;
    case 'updated_at':
      return <span className="whitespace-nowrap">{when(c.updated_at, timezone)}</span>;
    default: {
      const text = customText(field, c.custom_fields[col.slice(3)]);
      return text ? <span className="block max-w-[200px] truncate" title={text}>{text}</span> : <span className="text-muted">—</span>;
    }
  }
}

/**
 * Tabla de contactos con columnas configurables y selección (M3.4, ADR-46). El nombre abre el contacto. La tabla se desplaza dentro de su recuadro: la página
 * nunca se ensancha. Las casillas solo aparecen si la persona puede crear listas.
 */
export function ContactsTable({
  items,
  columns,
  catalog,
  fields,
  selected,
  selectable,
  timezone,
  sort,
  onSort,
  onToggle,
  onToggleAll,
  onOpen,
  onQuickOpen,
  sell,
  start,
  onStart,
  onSell,
}: {
  items: readonly Contact[];
  columns: readonly string[];
  catalog: readonly ColumnDef[];
  fields: readonly CustomField[];
  selected: ReadonlySet<string>;
  selectable: boolean;
  /** Zona horaria de la empresa, para mostrar «Creado» y «Actualizado». */
  timezone?: string | undefined;
  /** Orden actual y cómo cambiarlo desde los títulos de «Creado» y «Actualizado». */
  sort: SortKey;
  onSort: (k: SortKey) => void;
  onToggle: (id: string) => void;
  onToggleAll: (all: boolean) => void;
  onOpen: (c: Contact) => void;
  /** Abre la ficha del contacto en la sección elegida (acciones rápidas). */
  onQuickOpen: (c: Contact, tab: ContactTab) => void;
  /** «Registrar venta» en cada fila (ADR-85). */
  sell: SellAccess;
  start: SellAccess;
  onStart: (c: Contact) => void;
  onSell: (c: Contact) => void;
}) {
  const compact = useBreakpoint() === 'mobile';
  const label = new Map(catalog.map((c) => [c.key, c.label]));
  const byKey = new Map(fields.map((f) => [`cf:${f.key}`, f]));
  const all = items.length > 0 && items.every((c) => selected.has(c.id));
  return (
    <div className="overflow-x-auto rounded-2xl border border-line bg-surface">
      <table aria-label="Contactos" className="w-full min-w-max border-collapse text-[13px]">
        <thead>
          <tr className="border-b border-line text-left text-[12px] text-muted">
            {selectable ? (
              <th className="w-9 px-3 py-2.5">
                <input type="checkbox" aria-label="Seleccionar todos los contactos que se ven" checked={all} onChange={(e) => onToggleAll(e.target.checked)} />
              </th>
            ) : null}
            {columns.map((k) => {
              const s = SORTABLE[k];
              if (!s) return <th key={k} scope="col" className="whitespace-nowrap px-3 py-2.5 font-semibold">{label.get(k) ?? k}</th>;
              const dir = sort === s.desc ? 'descending' : sort === s.asc ? 'ascending' : 'none';
              return (
                <th key={k} scope="col" aria-sort={dir} className="whitespace-nowrap px-1 py-1 font-semibold">
                  <button type="button" onClick={() => onSort(dir === 'descending' ? s.asc : s.desc)} className="relative inline-flex min-h-9 items-center gap-1 rounded-lg px-2 font-semibold hover:bg-surface2 hover:text-fg max-md:min-h-11">
                    {label.get(k) ?? k}<span aria-hidden="true">{dir === 'descending' ? '↓' : dir === 'ascending' ? '↑' : '↕'}</span>
                    <span className="sr-only">{dir === 'descending' ? ', de más reciente a más antiguo. Pulsa para invertir' : dir === 'ascending' ? ', de más antiguo a más reciente. Pulsa para invertir' : '. Pulsa para ordenar por esta columna'}</span>
                  </button>
                </th>
              );
            })}
            <th scope="col" className="sticky right-0 whitespace-nowrap bg-surface px-3 py-2.5 font-semibold">Acciones</th>
          </tr>
        </thead>
        <tbody>
          {items.map((c) => (
            <tr key={c.id} className={`border-b border-line last:border-0 ${selected.has(c.id) ? 'bg-accent-soft' : 'hover:bg-surface2'}`}>
              {selectable ? (
                <td className="px-3 py-2.5">
                  <input type="checkbox" aria-label={`Seleccionar a ${c.name}`} checked={selected.has(c.id)} onChange={() => onToggle(c.id)} />
                </td>
              ) : null}
              {columns.map((k) => <td key={k} className="px-3 py-2.5 align-middle"><Cell c={c} col={k} field={byKey.get(k)} timezone={timezone} onOpen={onOpen} /></td>)}
              <td className={`sticky right-0 px-2 py-1.5 align-middle ${selected.has(c.id) ? 'bg-accent-soft' : 'bg-surface'}`}><ContactQuickActions contact={c} compact={compact} start={{ ...start, onStart: () => onStart(c) }} sell={{ ...sell, onSell: () => onSell(c) }} onOpenTab={(tab) => onQuickOpen(c, tab)} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
