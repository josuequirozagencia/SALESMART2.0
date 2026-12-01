import { playIncomingSound, soundReady } from './notifySound';

/**
 * Un solo sonido por suceso (V27), decidido en un único sitio y entre TODAS las pestañas de este navegador. El mismo suceso puede llegar por el tiempo real y, segundos después, por el aviso push; y un
 * mismo hecho puede producir dos avisos (un mensaje con mención). Por eso hay dos memorias: por identificador (60 s) y una ventana corta entre sonidos distintos (1,5 s). La cuenta vive en
 * `localStorage` (compartida entre pestañas) y se lee y escribe bajo un candado del navegador (`navigator.locks`) cuando existe.
 */
export const SEEN_KEY = 'ss.soundseen.v1';
export const SEEN_MS = 60_000;
export const BURST_MS = 1_500;

interface Ledger {
  ids: Record<string, number>;
  last: number;
}
let memory: Ledger = { ids: {}, last: 0 };

function read(): Ledger {
  try {
    const raw = window.localStorage.getItem(SEEN_KEY);
    if (raw === null) return memory;
    const v = JSON.parse(raw) as Partial<Ledger>;
    return { ids: typeof v.ids === 'object' && v.ids !== null ? v.ids : {}, last: typeof v.last === 'number' ? v.last : 0 };
  } catch {
    return memory;
  }
}

function write(v: Ledger): void {
  memory = v;
  try {
    window.localStorage.setItem(SEEN_KEY, JSON.stringify(v));
  } catch {
    /* sin almacenamiento: vale para esta pestaña */
  }
}

function locked<T>(fn: () => T): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : (navigator as { locks?: { request(name: string, cb: () => Promise<T>): Promise<T> } }).locks;
  return locks ? locks.request('ss-sound', () => Promise.resolve(fn())) : Promise.resolve(fn());
}

function take(id: string, sounds: boolean, now: number): boolean {
  const l = read();
  const ids = Object.fromEntries(Object.entries(l.ids).filter(([, at]) => now - at < SEEN_MS));
  if (ids[id] !== undefined) return false;
  ids[id] = now;
  // «Hace un momento sonó otro»: solo si de verdad sonó uno antes (y un reloj atrasado no silencia para siempre)
  const quiet = l.last > 0 && now >= l.last && now - l.last < BURST_MS;
  write({ ids, last: sounds && !quiet ? now : l.last });
  return sounds && !quiet;
}

/** ¿Debe sonar este suceso? Solo la primera vez que se pregunta por él y si no acaba de sonar otro. */
export const claimSound = (id: string, now = Date.now()): Promise<boolean> => locked(() => take(id, true, now));
/** Este suceso ya está atendido sin sonar (la persona lo tiene delante, o es una acción suya): que ninguna otra vía lo haga sonar. */
export const markSilent = (id: string, now = Date.now()): Promise<void> => locked(() => void take(id, false, now));

/**
 * Toca el sonido de UN suceso si le corresponde: una sola vez entre todas las vías (tiempo real y push) y todas las pestañas. Una pestaña que aún no puede sonar no se lo queda; una oculta espera un
 * instante para dar preferencia a la que la persona está viendo (que puede decidir que no debe sonar).
 */
export async function ringOnce(id: string, volume: number): Promise<void> {
  if (!soundReady()) return;
  if (document.visibilityState !== 'visible') await new Promise((r) => setTimeout(r, 300));
  if (await claimSound(id)) playIncomingSound(volume);
}

/** Solo pruebas. */
export function resetSoundLedger(): void {
  memory = { ids: {}, last: 0 };
  try {
    window.localStorage.removeItem(SEEN_KEY);
  } catch {
    /* nada */
  }
}
