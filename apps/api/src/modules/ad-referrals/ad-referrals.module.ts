import { Module } from '@nestjs/common';
import { AdReferralsService } from './ad-referrals.service';

/**
 * Solo `AdReferralsService` (titular, texto, dirección y miniatura pendiente de un anuncio), SIN `AttachmentsModule`: lo importa `ConversationsModule` directamente, para que
 * registrar el anuncio de un mensaje nunca dependa del almacenamiento ni cierre el ciclo `attachments → channels → conversations → ads`. `AdsModule` también lo importa, para que
 * `AdCreativesService` (que sí sube bytes) lo reutilice.
 */
@Module({ providers: [AdReferralsService], exports: [AdReferralsService] })
export class AdReferralsModule {}
