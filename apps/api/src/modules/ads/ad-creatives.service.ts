import { Inject, Injectable } from '@nestjs/common';
import { AdReferralsService, type AdInfo, type AdThumbnail } from '../ad-referrals';
import { AttachmentsService } from '../attachments';

export { adInfoOf, type AdInfo, type AdThumbnail } from '../ad-referrals';

/**
 * Los anuncios de un clic (v20, ADR-55): una fila por anuncio y empresa con su titular, texto, dirección, red y la miniatura guardada UNA sola vez en el almacenamiento. Corre bajo el
 * contexto de una empresa. Mejor esfuerzo: si el almacenamiento falla, el anuncio se recuerda sin miniatura y la siguiente vez que llegue se vuelve a intentar.
 *
 * La miniatura llega de dos formas, según el canal: por WhatsApp por QR, Evolution la manda inline (bytes) en el mismo aviso y se guarda de una vez (esta clase). Por Zernio (Messenger,
 * Instagram, WhatsApp vía Zernio) y por WhatsApp oficial, el referral de Meta solo trae una DIRECCIÓN («Escalamiento», enmienda a ADR-55): `ConversationsService` usa directamente
 * `AdReferralsService` (sin pasar por aquí) para no depender de `AttachmentsModule` y cerrar el ciclo `attachments → channels → conversations`; `AdThumbnailsJob` descarga esa
 * dirección aparte y entonces sí sube los bytes.
 */
@Injectable()
export class AdCreativesService {
  constructor(
    @Inject(AdReferralsService) private readonly referrals: AdReferralsService,
    @Inject(AttachmentsService) private readonly files: AttachmentsService,
  ) {}

  async remember(ad: AdInfo, thumbnail: AdThumbnail | null, organizationId: string): Promise<void> {
    const { supersededKey } = await this.referrals.remember(ad, thumbnail, organizationId, (bytes, mime) => this.files.putAsset(organizationId, 'ads', bytes, mime));
    if (supersededKey) await this.files.remove(supersededKey).catch(() => undefined);
  }
}
