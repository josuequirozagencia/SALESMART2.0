import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { uuidv7 } from '@sales-smart/shared';
import { Database, messageAttachments } from '../../db';
import { AppError, ConflictError, ForbiddenError, NotFoundError } from '../../errors';
import { TenantContext } from '../../tenant';
import { AttachmentsService } from '../attachments';
import { assertCanReply, loadConversation, scopeOf, type InboxAccess } from './inbox.access';
import { attachmentInfo, type AttachmentInfo } from './inbox.views';

export interface AttachmentUrl {
  url: string;
  expires_at: string;
  kind: string;
  mime_type: string;
  filename: string | null;
}

/**
 * Archivos adjuntos de una conversación (M5.6d, ADR-50): subir lo que la persona quiere enviar y entregar (con una URL firmada de pocos minutos) lo que ya está guardado.
 *  - SUBIR: quien puede responder esa conversación (mismas reglas que responder). El archivo se revisa (tipo declarado, tamaño y contenido real), el audio grabado se convierte a
 *    OGG/Opus, pasa por el antivirus y se guarda bajo `org/<organización>/…`. Queda un adjunto `ready` sin mensaje: se envía con `POST …/messages { attachment_id }`; si nadie lo
 *    envía en 24 h vence y se borra.
 *  - ENTREGAR: quien puede VER la conversación (404 si no). Solo se entrega lo `ready`: lo que se está descargando, falló, venció o tenía un virus responde 409 con el motivo.
 * Nunca se devuelve la clave del almacenamiento. El nombre y el contenido son datos del cliente: no van a logs ni a la auditoría.
 */
@Injectable()
export class ConversationAttachmentsService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AttachmentsService) private readonly files: AttachmentsService,
  ) {}

  /** `asFile`: una foto o un video que se enviará como archivo original (documento), sin convertirse; solo por WhatsApp por QR (409 `AS_FILE_UNSUPPORTED`). */
  async upload(access: InboxAccess, conversationId: string, file: { bytes: Buffer; contentType: string | undefined; filename: string | null }, asFile = false): Promise<AttachmentInfo> {
    const scope = scopeOf(access);
    const provider = await this.assertWritable(scope, conversationId);
    if (asFile && provider !== 'evolution' && provider !== 'waha') throw new ConflictError('AS_FILE_UNSUPPORTED', 'Enviar fotos o videos como archivo original solo está disponible por WhatsApp por QR');
    return this.store(scope.userId, conversationId, file, asFile);
  }

  /**
   * Un archivo de la biblioteca de la empresa (V21, ADR-75 #3) como adjunto de ESTA conversación: se COPIA a un adjunto propio (se vuelve a revisar y a guardar bajo `attachments/`), así que archivar o
   * quitar el original no rompe lo ya enviado y el vencimiento de los adjuntos nunca alcanza a la biblioteca. Primero se comprueba que la persona puede escribir aquí; solo entonces se lee el original.
   * Queda `ready` sin mensaje: se envía con `POST …/messages { attachment_id }` (o lo hace `POST …/library/:assetId/send`).
   */
  async fromLibrary(access: InboxAccess, conversationId: string, load: () => Promise<{ bytes: Buffer; contentType: string; filename: string; sourceAssetId: string }>): Promise<AttachmentInfo> {
    const scope = scopeOf(access);
    await this.assertWritable(scope, conversationId);
    const file = await load();
    return this.store(scope.userId, conversationId, file, false, file.sourceAssetId);
  }

  /** 404, 403 o 409 si esta persona no puede escribir aquí; devuelve el proveedor de la conexión. */
  private async assertWritable(scope: ReturnType<typeof scopeOf>, conversationId: string): Promise<string> {
    if (!scope.canReply) throw new ForbiddenError();
    // Primero se comprueba que la persona puede escribir en la conversación: no se gasta almacenamiento ni antivirus en algo que no podrá enviar
    return this.db.withTenant(async (tx) => {
      const { c, channel, collab } = await loadConversation(tx, scope, conversationId);
      assertCanReply(scope, c, channel.state, collab, channel.provider);
      if (channel.provider === 'ghl') throw new ConflictError('GHL_TEXT_ONLY', 'Por ahora, por GoHighLevel solo se pueden enviar mensajes de texto');
      return channel.provider;
    });
  }

  private async store(userId: string | null, conversationId: string, file: { bytes: Buffer; contentType: string | undefined; filename: string | null }, asFile = false, sourceAssetId: string | null = null): Promise<AttachmentInfo> {
    const prepared = await this.files.prepareUpload(file.bytes, file.contentType, file.filename, asFile);
    const id = uuidv7();
    const organizationId = TenantContext.current().organizationId;
    const stored = await this.files.scanAndStore(organizationId, id, prepared);
    try {
      const [row] = await this.db.withTenant((tx) =>
        tx
          .insert(messageAttachments)
          .values({
            id,
            conversationId,
            direction: 'out',
            kind: prepared.kind,
            mimeType: prepared.mime,
            filename: prepared.filename,
            sizeBytes: prepared.bytes.length,
            storageKey: stored.key,
            checksum: prepared.checksum,
            state: 'ready',
            scanStatus: stored.scanStatus,
            sourceAssetId,
            createdBy: userId,
          })
          .returning(),
      );
      return attachmentInfo(row!);
    } catch (e) {
      // Si no se pudo anotar, el archivo no debe quedar suelto en el almacenamiento
      await this.files.remove(stored.key);
      throw e;
    }
  }

  /** La URL firmada de un adjunto. Con `format = 'm4a'`, un audio OGG se entrega como copia en M4A (para los navegadores que no reproducen OGG); lo demás, tal cual. */
  async url(access: InboxAccess, attachmentId: string, format?: 'm4a'): Promise<AttachmentUrl> {
    const scope = scopeOf(access);
    const row = await this.db.withTenant(async (tx) => {
      const [a] = await tx.select().from(messageAttachments).where(eq(messageAttachments.id, attachmentId)).limit(1);
      if (!a) throw new NotFoundError();
      await loadConversation(tx, scope, a.conversationId); // 404 si la persona no puede ver la conversación
      return a;
    });
    if (row.state !== 'ready' || !row.storageKey) throw this.notReady(row.state, row.error);
    if (format === 'm4a' && row.kind === 'audio' && row.mimeType === 'audio/ogg') {
      const key = await this.files.playbackCopy(row.organizationId, row.id, row.storageKey);
      const copy = await this.files.signedUrl(key, 'audio', 'audio/mp4', 'audio.m4a');
      return { url: copy.url, expires_at: copy.expiresAt.toISOString(), kind: row.kind, mime_type: 'audio/mp4', filename: 'audio.m4a' };
    }
    const signed = await this.files.signedUrl(row.storageKey, row.kind as 'image', row.mimeType, row.filename);
    return { url: signed.url, expires_at: signed.expiresAt.toISOString(), kind: row.kind, mime_type: row.mimeType, filename: row.filename };
  }

  private notReady(state: string, error: string | null): AppError {
    if (state === 'pending') return new AppError(409, 'ATTACHMENT_NOT_READY', 'El archivo todavía se está descargando');
    if (state === 'infected') return new AppError(409, 'ATTACHMENT_INFECTED', error ?? 'El antivirus bloqueó este archivo');
    if (state === 'expired') return new AppError(409, 'ATTACHMENT_EXPIRED', 'El archivo venció porque no se envió');
    return new AppError(409, 'ATTACHMENT_FAILED', error ?? 'El archivo no está disponible');
  }
}
