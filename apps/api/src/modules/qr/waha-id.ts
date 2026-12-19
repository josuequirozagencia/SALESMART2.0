// WAHA nombra cada mensaje `{fromMe}_{chat}_{id}[_{participante}]`, y el chat cambia según quién avise (`@c.us` al enviar, `@lid` en el aviso). Lo estable es el id: es lo que se guarda, como en Evolution.
export const wahaBareId = (id: string): string => /^(?:true|false)_[^_]+_([^_]+)(?:_.*)?$/.exec(id)?.[1] ?? id;

/** El identificador completo que piden las rutas de WAHA para citar, editar o borrar. Uno ya completo se deja igual. */
export const wahaFullId = (fromMe: boolean, chatId: string, id: string): string => (id.includes('_') ? id : `${String(fromMe)}_${chatId}_${id}`);
