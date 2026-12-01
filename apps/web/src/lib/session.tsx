import { useQueryClient } from '@tanstack/react-query';
import { clearDrafts } from '../features/inbox/draftStore';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, CSRF_HEADER, CSRF_VALUE, onSessionLost, refreshSession, tokens } from './api';
import { claimBrowserPush, dropBrowserPush } from './push';
import type { LoginResponse, Me, ViewAsRole } from './types';

export type AuthState = { status: 'loading' } | { status: 'anon' } | { status: 'authed'; me: Me };

interface SessionApi {
  state: AuthState;
  login(email: string, password: string): Promise<Me>;
  logout(): Promise<void>;
  /** Entra a otra organización (o vuelve al origen con `null`) sin cerrar sesión. El servidor decide si hay derecho (404 si no). */
  switchContext(target: string | null): Promise<Me>;
  /** «Ver como» otro rol (solo lectura), o `null` para volver a la vista propia (M10.5). */
  viewAs(role: ViewAsRole | null): Promise<Me>;
  /** Vuelve a preguntar «quién soy» (V25: tras cambiar el nombre de la empresa o el propio), sin cerrar sesión ni perder lo cargado. */
  refreshMe(): Promise<void>;
}

const Ctx = createContext<SessionApi | null>(null);

/**
 * Recuperar la sesión al cargar la página: UN solo refresh aunque el efecto se ejecute dos veces (React StrictMode en
 * desarrollo, montajes repetidos). Un segundo refresh con la cookie ya rotada revocaría la sesión (ADR-26).
 */
let boot: Promise<Me | null> | null = null;
function bootstrap(): Promise<Me | null> {
  boot ??= (async () => {
    if (!(await refreshSession())) return null;
    try {
      return await api<Me>('/auth/me');
    } catch {
      return null;
    }
  })();
  return boot;
}
/** Solo pruebas: cada test arranca sin sesión recordada. */
export function resetBootstrapForTests(): void {
  boot = null;
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ status: 'loading' });
  const qc = useQueryClient();

  useEffect(() => {
    let alive = true;
    void bootstrap().then((me) => {
      if (alive) setState(me ? { status: 'authed', me } : { status: 'anon' });
    });
    const off = onSessionLost(() => {
      tokens.set(null);
      qc.clear();
      setState({ status: 'anon' });
    });
    return () => {
      alive = false;
      off();
    };
  }, [qc]);

  const login = useCallback(async (email: string, password: string): Promise<Me> => {
    const r = await api<LoginResponse>('/auth/login', { method: 'POST', auth: false, body: { email, password } });
    tokens.set(r.access_token);
    const me: Me = { user: r.user, organization: r.organization, role: r.role, home: r.home, acting_as: r.acting_as, read_only: r.read_only, access_level: r.access_level, viewing_as: r.viewing_as, view_as_options: r.view_as_options };
    qc.clear(); // nada de datos de una sesión anterior
    setState({ status: 'authed', me });
    return me;
  }, [qc]);

  // V27: si los avisos de este navegador eran de otra persona, dejan de llegar al entrar
  const userId = state.status === 'authed' ? state.me.user.id : null;
  useEffect(() => {
    if (userId) void claimBrowserPush(userId);
  }, [userId]);

  const logout = useCallback(async (): Promise<void> => {
    // V27: antes de perder la sesión, este navegador se da de baja de los avisos (sin demorar el cierre más de 3 s)
    await Promise.race([dropBrowserPush(), new Promise((r) => setTimeout(r, 3_000))]);
    try {
      await api<void>('/auth/logout', { method: 'POST', auth: false, body: {}, headers: { [CSRF_HEADER]: CSRF_VALUE } });
    } catch {
      /* aunque falle la red, la sesión local se cierra; el servidor la vence sola */
    }
    tokens.set(null);
    boot = Promise.resolve(null);
    qc.clear();
    // Los borradores del redactor son de esta persona y esta sesión: no deben verse al entrar otra
    clearDrafts();
    setState({ status: 'anon' });
  }, [qc]);

  const switchContext = useCallback(async (target: string | null): Promise<Me> => {
    const me = await api<Me>('/context/switch', { method: 'POST', body: { target } });
    qc.clear(); // los datos de un contexto jamás se muestran en otro
    setState({ status: 'authed', me });
    return me;
  }, [qc]);

  const viewAs = useCallback(async (role: ViewAsRole | null): Promise<Me> => {
    const me = await api<Me>('/context/view-as', { method: 'POST', body: { role } });
    qc.clear(); // los datos cambian con los permisos de la vista: nada de la anterior se queda en pantalla
    setState({ status: 'authed', me });
    return me;
  }, [qc]);

  const refreshMe = useCallback(async (): Promise<void> => {
    const me = await api<Me>('/auth/me');
    boot = Promise.resolve(me);
    setState({ status: 'authed', me });
  }, []);

  const value = useMemo(() => ({ state, login, logout, switchContext, viewAs, refreshMe }), [state, login, logout, switchContext, viewAs, refreshMe]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession(): SessionApi {
  const v = useContext(Ctx);
  if (!v) throw new Error('useSession fuera de SessionProvider');
  return v;
}
