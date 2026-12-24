/** Clases compartidas de los pasos del editor de formularios (las mismas del resto de Configuración). */
export const selectCls = 'w-full rounded-[10px] border border-line bg-surface px-3 py-[11px] text-[14px] font-normal text-fg';
export const areaCls = 'min-h-[84px] w-full rounded-[10px] border border-line bg-surface px-3 py-2.5 text-[14px] font-normal text-fg';
/** Una casilla con su texto: el área que se toca mide al menos 44 px en pantallas táctiles. */
export const checkCls = 'inline-flex min-h-11 items-center gap-2 text-[13.5px] font-semibold md:min-h-0';
export const STEP_TITLE = 'text-[15px] font-bold';

export const STATUS_LABEL = { draft: 'Borrador', published: 'Publicado', paused: 'Pausado' } as const;
export const STATUS_KIND = { draft: 'muted', published: 'ok', paused: 'warn' } as const;
