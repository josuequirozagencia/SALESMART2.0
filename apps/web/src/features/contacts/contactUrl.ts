import { dateFromParams, dateParams, isActiveDate } from './contactDates';
import { NO_CONTACT_FILTERS, SORT_PARAMS, type ContactFilters, type SortKey } from './useContacts';

/** Parámetros de la dirección de la página que pertenecen a los filtros (los demás se respetan tal cual). */
const KEYS = ['q', 'owner', 'consent', 'company', 'follow_up', 'qualified', 'qualified_preset', 'qualified_from', 'qualified_to', 'tag', 'cf', 'sort', 'created_preset', 'created_from', 'created_to', 'updated_preset', 'updated_from', 'updated_to'] as const;
const CONSENTS: ReadonlySet<string> = new Set(['granted', 'revoked', 'unknown']);
const FOLLOW_UPS: ReadonlySet<string> = new Set(['any', 'active', 'paused', 'finished_no_reply', 'replied', 'cancelled']);
/** En la dirección el orden se escribe con el nombre del filtro, no con el parámetro interno del servidor. */
const SORT_KEYS = Object.keys(SORT_PARAMS) as SortKey[];

/** Los filtros como parámetros de la dirección, sobre los que ya tenía la página (se conservan los ajenos). Sin filtros ni orden por omisión, no queda nada. */
export function filtersToParams(f: ContactFilters, base: URLSearchParams = new URLSearchParams()): URLSearchParams {
  const p = new URLSearchParams(base);
  for (const k of KEYS) p.delete(k);
  if (f.q.trim()) p.set('q', f.q.trim());
  if (f.owner) p.set('owner', f.owner);
  if (f.consent) p.set('consent', f.consent);
  if (f.company) p.set('company', f.company);
  if (f.followUp) p.set('follow_up', f.followUp);
  if (f.qualified) p.set('qualified', f.qualified);
  for (const [k, v] of dateParams('qualified', f.qualifiedAt)) p.set(k, v);
  for (const t of f.tags) p.append('tag', t);
  for (const c of f.cf) p.append('cf', c);
  for (const [k, v] of [...dateParams('created', f.created), ...dateParams('updated', f.updated)]) p.set(k, v);
  if (f.sort !== NO_CONTACT_FILTERS.sort) p.set('sort', f.sort);
  return p;
}

/** Lo contrario: lee los filtros de la dirección. Un valor que no se entiende se ignora (nunca rompe la pantalla ni llega al servidor). */
export function filtersFromParams(p: URLSearchParams): ContactFilters {
  const consent = p.get('consent') ?? '';
  const followUp = p.get('follow_up') ?? '';
  const sort = p.get('sort') ?? '';
  const qualified = p.get('qualified');
  const qualifiedAt = dateFromParams((k) => p.get(k), 'qualified');
  return {
    ...NO_CONTACT_FILTERS,
    q: p.get('q') ?? '',
    owner: p.get('owner') ?? '',
    consent: CONSENTS.has(consent) ? (consent as ContactFilters['consent']) : '',
    company: p.get('company') ?? '',
    followUp: FOLLOW_UPS.has(followUp) ? (followUp as ContactFilters['followUp']) : '',
    // Pedir un periodo implica «calificados»: un «sin calificar» con periodo no existe
    qualified: qualified === 'yes' || (qualified === 'no' && !isActiveDate(qualifiedAt)) ? qualified : '',
    qualifiedAt,
    tags: p.getAll('tag'),
    cf: p.getAll('cf'),
    created: dateFromParams((k) => p.get(k), 'created'),
    updated: dateFromParams((k) => p.get(k), 'updated'),
    sort: (SORT_KEYS as string[]).includes(sort) ? (sort as SortKey) : NO_CONTACT_FILTERS.sort,
  };
}
