import { accessResetMail, appointmentMail, accessResetNoticeMail, calendarReconnectMail, paymentFailedMail, companyDeletedMail, companyExportReadyMail, companyPurgeNoticeMail, companyRecoveredMail, invitationMail, ownershipChangeMail, passwordResetMail, verificationMail, type MailContent } from './templates';
import type { AccessResetMail, AppointmentMail, AccessResetNoticeMail, CalendarReconnectMail, CompanyDeletedMail, CompanyExportReadyMail, CompanyPurgeNoticeMail, CompanyRecoveredMail, InvitationMail, MailProvider, OwnershipChangeMail, PasswordResetMail, PaymentFailedMail, VerificationMail } from './ports';

export interface ResendOptions {
  apiKey: string;
  /** Remitente verificado en Resend: «Sales Smart <no-reply@dominio>» o solo la dirección. */
  from: string;
  /** Solo pruebas: sustituye a `fetch` global. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  baseUrl?: string;
}

/** El mismo remitente verificado, con el nombre de la empresa a la vista. Fuera lo que podría romper la cabecera o parecer otra dirección. */
export function fromWithName(from: string, name: string): string {
  const address = /<([^<>]+)>\s*$/.exec(from)?.[1] ?? from.trim();
  const clean = name.replace(/[^\p{L}\p{N} .&'-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  return clean === '' ? from : `"${clean}" <${address}>`;
}

/**
 * Adaptador de correo transaccional sobre Resend (ADR-37). Detrás del puerto `MailProvider`: el núcleo no conoce a Resend.
 *  - Host fijo (api.resend.com): nada de la petición del usuario decide a dónde se envía la llamada.
 *  - La clave solo viaja en la cabecera Authorization y NUNCA aparece en mensajes de error ni en logs.
 *  - Tiempo máximo por envío; un fallo lanza (el servicio lo registra y el usuario puede reenviar), jamás finge éxito.
 */
export class ResendMailProvider implements MailProvider {
  readonly available = true;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly url: string;

  constructor(private readonly opts: ResendOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.url = `${opts.baseUrl ?? 'https://api.resend.com'}/emails`;
  }

  sendVerificationCode(mail: VerificationMail): Promise<void> {
    return this.send(mail.to, () => verificationMail(mail));
  }

  sendPasswordReset(mail: PasswordResetMail): Promise<void> {
    return this.send(mail.to, () => passwordResetMail(mail));
  }

  sendInvitation(mail: InvitationMail): Promise<void> {
    return this.send(mail.to, () => invitationMail(mail));
  }

  sendOwnershipChange(mail: OwnershipChangeMail): Promise<void> {
    return this.send(mail.to, () => ownershipChangeMail(mail));
  }

  sendCompanyDeleted(mail: CompanyDeletedMail): Promise<void> {
    return this.send(mail.to, () => companyDeletedMail(mail));
  }

  sendCompanyPurgeNotice(mail: CompanyPurgeNoticeMail): Promise<void> {
    return this.send(mail.to, () => companyPurgeNoticeMail(mail));
  }

  sendCompanyExportReady(mail: CompanyExportReadyMail): Promise<void> {
    return this.send(mail.to, () => companyExportReadyMail(mail));
  }

  sendCompanyRecovered(mail: CompanyRecoveredMail): Promise<void> {
    return this.send(mail.to, () => companyRecoveredMail(mail));
  }

  sendCalendarReconnect(mail: CalendarReconnectMail): Promise<void> {
    return this.send(mail.to, () => calendarReconnectMail(mail));
  }
  sendAccessReset(mail: AccessResetMail): Promise<void> {
    return this.send(mail.to, () => accessResetMail(mail));
  }
  sendAccessResetNotice(mail: AccessResetNoticeMail): Promise<void> {
    return this.send(mail.to, () => accessResetNoticeMail(mail));
  }
  sendPaymentFailed(mail: PaymentFailedMail): Promise<void> {
    return this.send(mail.to, () => paymentFailedMail(mail));
  }

  sendAppointment(mail: AppointmentMail): Promise<void> {
    return this.send(mail.to, () => appointmentMail(mail), { from: fromWithName(this.opts.from, mail.organizationName), ...(mail.replyTo ? { replyTo: mail.replyTo } : {}), idempotencyKey: mail.idempotencyKey });
  }

  /** La plantilla se construye DENTRO de la función asíncrona: un error de plantilla es un rechazo, nunca una excepción síncrona. */
  private async send(to: string, build: () => MailContent, o: { from?: string; replyTo?: string; idempotencyKey?: string } = {}): Promise<void> {
    const c = build();
    let res: Response;
    try {
      res = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.opts.apiKey}`, 'content-type': 'application/json', 'user-agent': 'sales-smart/2.0', ...(o.idempotencyKey ? { 'idempotency-key': o.idempotencyKey } : {}) },
        body: JSON.stringify({ from: o.from ?? this.opts.from, to: [to], subject: c.subject, html: c.html, text: c.text, ...(o.replyTo ? { reply_to: o.replyTo } : {}) }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      // El mensaje no lleva detalles de la excepción (pueden incluir la URL o cabeceras); la causa queda adjunta pero el servicio solo registra el mensaje
      throw new Error(e instanceof Error && e.name === 'TimeoutError' ? 'Resend: tiempo de espera agotado' : 'Resend: no se pudo conectar', { cause: e });
    }
    if (res.ok) return;
    let detail = '';
    try {
      const j = (await res.json()) as { name?: string; message?: string };
      detail = [j.name, j.message].filter(Boolean).join(': ').slice(0, 200);
    } catch {
      /* cuerpo no JSON */
    }
    throw new Error(`Resend respondió ${res.status}${detail ? ` (${detail})` : ''}`);
  }
}
