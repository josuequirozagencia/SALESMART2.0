import { createHash } from 'node:crypto';
import { CalendarError, type CalendarEventInput, type CalendarEventRef, type CalendarInfo, type CalendarProvider, type MeetingInfo, type OAuthClient, type TokenSet } from './calendar.ports';

/** Lo que el fake «hizo» en Google, en orden (las pruebas lo leen). */
export type FakeCalendarCall =
  | { kind: 'authorizeUrl'; scopes: readonly string[]; state: string }
  | { kind: 'exchangeCode'; code: string }
  | { kind: 'accessToken' }
  | { kind: 'accountEmail' }
  | { kind: 'createCalendar'; name: string; timeZone: string }
  | { kind: 'listCalendars' }
  | { kind: 'revoke'; token: string }
  | { kind: 'createEvent'; calendarId: string; event: CalendarEventInput }
  | { kind: 'updateEvent'; calendarId: string; eventId: string; event: CalendarEventInput }
  | { kind: 'deleteEvent'; calendarId: string; eventId: string };

/**
 * Fake del calendario para pruebas. Código válido: `good` (o `good-<n>`); cualquier otro ⇒ rechazo. Verifica PKCE de verdad (el verificador debe corresponder al desafío de la dirección que se
 * generó). Debe pasar el mismo contract test que el adaptador real.
 */
export class FakeCalendarProvider implements CalendarProvider {
  readonly kind = 'fake' as const;
  readonly calls: FakeCalendarCall[] = [];
  /** Alcances que «concede» la persona al canjear el código (las pruebas los recortan para simular que desmarcó alguno). Si es null, concede los pedidos. */
  grantedScopes: string[] | null = null;
  email: string | null = 'ana.perez@example.com';
  calendars: CalendarInfo[] = [
    { id: 'primary-cal', name: 'ana.perez@example.com', primary: true, writable: true },
    { id: 'ventas-cal', name: 'Ventas', primary: false, writable: true },
  ];
  /** Los eventos que «tiene Google», por calendario e id (las pruebas los leen y los borran para simular que la persona los quitó). `meeting`: la reunión de Meet del evento, si la tiene. */
  readonly events = new Map<string, CalendarEventInput & { calendarId: string; etag: string; meetingInfo?: MeetingInfo; pendingPolls?: number }>();
  /** Qué pasa cuando se pide una reunión de Meet: `ready` (entrega el enlace al instante), `slow` (queda `pending` durante `slowPolls` consultas), `fail` (Google no la entrega). */
  meet: 'ready' | 'slow' | 'fail' = 'ready';
  slowPolls = 2;
  /** Los refresh tokens que «siguen vigentes». */
  readonly liveRefreshTokens = new Set<string>();
  /** Si es true, Google «no entrega» refresh token. */
  withoutRefreshToken = false;
  private lastRequested: readonly string[] = [];
  private issued = new Set<string>();
  private used = new Set<string>();
  private lastChallenge = '';
  private failures: Array<{ error: CalendarError; on: FakeCalendarCall['kind'] | null }> = [];
  private n = 0;

  /** Un código de autorización de un solo uso (lo que Google entrega a la persona al aprobar). */
  issueCode(): string {
    this.n += 1;
    const code = `good-${this.n}`;
    this.issued.add(code);
    return code;
  }

  /** La próxima llamada a Google (o la próxima de ese tipo, si se indica) falla con este error. */
  failNext(e: CalendarError, on: FakeCalendarCall['kind'] | null = null): void {
    this.failures.push({ error: e, on });
  }

  private maybeFail(kind: FakeCalendarCall['kind']): void {
    const i = this.failures.findIndex((f) => f.on === null || f.on === kind);
    if (i >= 0) throw this.failures.splice(i, 1)[0]!.error;
  }

  authorizeUrl(i: { client: OAuthClient; redirectUri: string; scopes: readonly string[]; state: string; codeChallenge: string }): string {
    this.calls.push({ kind: 'authorizeUrl', scopes: i.scopes, state: i.state });
    this.lastRequested = i.scopes;
    this.lastChallenge = i.codeChallenge;
    const u = new URL('https://fake-google.test/o/oauth2/v2/auth');
    u.searchParams.set('client_id', i.client.clientId);
    u.searchParams.set('redirect_uri', i.redirectUri);
    u.searchParams.set('scope', i.scopes.join(' '));
    u.searchParams.set('state', i.state);
    u.searchParams.set('code_challenge', i.codeChallenge);
    u.searchParams.set('code_challenge_method', 'S256');
    u.searchParams.set('access_type', 'offline');
    u.searchParams.set('prompt', 'consent');
    return u.toString();
  }

  async exchangeCode(i: { client: OAuthClient; redirectUri: string; code: string; codeVerifier: string }): Promise<TokenSet> {
    await Promise.resolve();
    this.calls.push({ kind: 'exchangeCode', code: i.code });
    this.maybeFail('exchangeCode');
    // `good` es un código siempre válido (comodidad para las pruebas); los de `issueCode()` valen UNA sola vez, como los de Google
    const valid = i.code === 'good' || (this.issued.has(i.code) && !this.used.has(i.code));
    this.used.add(i.code);
    if (!valid) throw new CalendarError('Google rechazó la autorización. Vuelve a conectar', false, true);
    const challenge = createHash('sha256').update(i.codeVerifier).digest('base64url');
    if (challenge !== this.lastChallenge) throw new CalendarError('Google rechazó la autorización. Vuelve a conectar', false, true);
    if (this.withoutRefreshToken) throw new CalendarError('Google no entregó el permiso permanente: vuelve a conectar y acepta todos los permisos', false, true);
    this.n += 1;
    const refreshToken = `refresh-token-${this.n}`;
    this.liveRefreshTokens.add(refreshToken);
    return { accessToken: `access-token-${this.n}`, refreshToken, expiresInSeconds: 3600, scopes: this.grantedScopes ?? [...this.lastRequested] };
  }

  async accessToken(i: { client: OAuthClient; refreshToken: string }): Promise<{ accessToken: string; expiresInSeconds: number }> {
    await Promise.resolve();
    this.calls.push({ kind: 'accessToken' });
    this.maybeFail('accessToken');
    if (!this.liveRefreshTokens.has(i.refreshToken)) throw new CalendarError('Google rechazó la autorización. Vuelve a conectar', false, true);
    return { accessToken: `access-for-${i.refreshToken}`, expiresInSeconds: 3600 };
  }

  async accountEmail(): Promise<string | null> {
    await Promise.resolve();
    this.calls.push({ kind: 'accountEmail' });
    this.maybeFail('accountEmail');
    return this.email;
  }

  async createCalendar(i: { accessToken: string; name: string; timeZone: string }): Promise<CalendarInfo> {
    await Promise.resolve();
    this.calls.push({ kind: 'createCalendar', name: i.name, timeZone: i.timeZone });
    this.maybeFail('createCalendar');
    this.n += 1;
    const cal = { id: `created-cal-${this.n}`, name: i.name, primary: false, writable: true };
    this.calendars.push(cal);
    return cal;
  }

  async listCalendars(): Promise<CalendarInfo[]> {
    await Promise.resolve();
    this.calls.push({ kind: 'listCalendars' });
    this.maybeFail('listCalendars');
    return this.calendars.map((c) => ({ ...c }));
  }

  async revoke(i: { token: string }): Promise<void> {
    await Promise.resolve();
    this.calls.push({ kind: 'revoke', token: i.token });
    this.maybeFail('revoke');
    this.liveRefreshTokens.delete(i.token);
  }

  async createEvent(i: { accessToken: string; calendarId: string; event: CalendarEventInput }): Promise<CalendarEventRef> {
    await Promise.resolve();
    this.calls.push({ kind: 'createEvent', calendarId: i.calendarId, event: i.event });
    this.maybeFail('createEvent');
    const key = `${i.calendarId}/${i.event.id}`;
    if (this.events.has(key)) throw new CalendarError('Ya existe un evento con ese id', false, false, 'exists');
    this.n += 1;
    const etag = `"etag-${this.n}"`;
    const meeting = i.event.meeting ? this.requestMeeting() : undefined;
    this.events.set(key, { ...i.event, calendarId: i.calendarId, etag, ...(meeting ? { meetingInfo: meeting.info, pendingPolls: meeting.polls } : {}) });
    return { eventId: i.event.id, etag, meeting: meeting?.info ?? { state: 'none', url: null } };
  }

  async updateEvent(i: { accessToken: string; calendarId: string; eventId: string; event: CalendarEventInput }): Promise<CalendarEventRef> {
    await Promise.resolve();
    this.calls.push({ kind: 'updateEvent', calendarId: i.calendarId, eventId: i.eventId, event: i.event });
    this.maybeFail('updateEvent');
    const key = `${i.calendarId}/${i.eventId}`;
    const prev = this.events.get(key);
    if (!prev) throw new CalendarError('El evento ya no existe en Google', false, false, 'gone');
    this.n += 1;
    const etag = `"etag-${this.n}"`;
    // Es un PARCHE: lo que no se manda se conserva; la reunión solo cambia si se pide una nueva y no hay una lista o en preparación
    let meeting = prev.meetingInfo;
    let pendingPolls = prev.pendingPolls;
    if (meeting?.state === 'pending') {
      pendingPolls = Math.max(0, (pendingPolls ?? 0) - 1);
      if (pendingPolls === 0) meeting = { state: 'ready', url: this.nextMeetUrl() };
    } else if (i.event.meeting && (!meeting || meeting.state === 'none' || meeting.state === 'failed')) {
      const m = this.requestMeeting();
      meeting = m.info;
      pendingPolls = m.polls;
    }
    this.events.set(key, { ...i.event, meetingInfo: meeting, pendingPolls, calendarId: i.calendarId, etag });
    return { eventId: i.eventId, etag, meeting: meeting ?? { state: 'none', url: null } };
  }

  /** Un enlace de Meet de mentira con la forma real (abc-defg-hij). */
  private nextMeetUrl(): string {
    this.n += 1;
    const letters = 'abcdefghijklmnopqrstuvwxyz';
    const pick = (k: number, len: number): string => Array.from({ length: len }, (_, j) => letters[(this.n * 7 + k * 5 + j * 3) % 26]).join('');
    return `https://meet.google.com/${pick(1, 3)}-${pick(2, 4)}-${pick(3, 3)}`;
  }

  private requestMeeting(): { info: MeetingInfo; polls: number } {
    if (this.meet === 'fail') return { info: { state: 'failed', url: null }, polls: 0 };
    if (this.meet === 'slow') return { info: { state: 'pending', url: null }, polls: this.slowPolls };
    return { info: { state: 'ready', url: this.nextMeetUrl() }, polls: 0 };
  }

  async deleteEvent(i: { accessToken: string; calendarId: string; eventId: string }): Promise<void> {
    await Promise.resolve();
    this.calls.push({ kind: 'deleteEvent', calendarId: i.calendarId, eventId: i.eventId });
    this.maybeFail('deleteEvent');
    this.events.delete(`${i.calendarId}/${i.eventId}`);
  }
}
