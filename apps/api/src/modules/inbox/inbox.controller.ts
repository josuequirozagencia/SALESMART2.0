import { Body, Controller, Delete, Get, Header, Headers, HttpCode, Inject, Param, Patch, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { ForbiddenError, ValidationError } from '../../errors';
import { ZodValidationPipe } from '../../http';
import type { AuthedRequest } from '../../http/access.guard';
import { RequirePermission } from '../../rbac';
import { LibraryService } from '../library';
import { AssignmentViewService } from './assignment.view.service';
import { ConversationAttachmentsService } from './conversation-attachments.service';
import { ConversationStartService, type StartAccess } from './conversation-start.service';
import { HeldMessagesService } from './held-messages.service';
import type { InboxAccess } from './inbox.access';
import { createScheduledSchema, editMessageSchema, type EditMessageDto, heldTextSchema, sendDelaySchema, type HeldTextDto, type SendDelayDto, forwardSchema, type ForwardDto, listConversationsQuerySchema, listScheduledQuerySchema, messagesQuerySchema, noteSchema, reactionSchema, replySchema, setQueueSchema, sendMediaSchema, sendTemplateSchema, startConversationSchema, startTemplatesQuerySchema, type StartConversationDto, type StartTemplatesQuery, type CreateScheduledDto, type ListConversationsQuery, type ListScheduledQuery, type MessagesQuery, type NoteDto, type ReactionDto, type ReplyDto, type SetQueueDto, type SendMediaDto, type SendTemplateDto } from './inbox.dto';
import { InboxService } from './inbox.service';
import { MentionsService } from './mentions.service';
import { MessageChangesService } from './message-changes.service';
import { MessageForwardService } from './message-forward.service';
import { OutboundService } from './outbound.service';
import { ReactionsService } from './reactions.service';
import { ScheduledMessagesService } from './scheduled-messages.service';
import { shareSchema, transferSchema, type ShareDto, type TransferDto } from './sharing.dto';
import { SharingService } from './sharing.service';

const idParam = new ZodValidationPipe(z.uuid());

/** Lo que la persona puede ver y hacer, sacado de sus permisos VERIFICADOS (nunca de la petición). */
const accessOf = (req: AuthedRequest): InboxAccess => ({
  viewAll: req.principal?.permissions?.has('inbox.view_all') === true,
  canReply: req.principal?.permissions?.has('inbox.reply') === true,
  canTransfer: req.principal?.permissions?.has('inbox.transfer') === true,
  canShare: req.principal?.permissions?.has('inbox.share') === true,
  canDelete: req.principal?.permissions?.has('conversations.delete') === true,
  canSetQueue: req.principal?.permissions?.has('inbox.set_queue') === true,
});

const startAccessOf = (req: AuthedRequest): StartAccess => ({ ...accessOf(req), contactsViewAll: req.principal?.permissions?.has('contacts.view_all') === true });

/**
 * Inbox (M5.4, ADR-16/50). Tenant: la empresa sale del contexto verificado. `no-store`: son conversaciones con datos personales.
 * Ver exige `inbox.read` (con `inbox.view_all`, todas las de la empresa; sin él, solo las asignadas a la persona); aceptar, responder, escribir notas y finalizar,
 * `inbox.reply`. Lo que la persona no puede ver responde 404 igual que lo inexistente.
 */
@Controller('conversations')
export class InboxController {
  constructor(
    @Inject(InboxService) private readonly inbox: InboxService,
    @Inject(OutboundService) private readonly outbound: OutboundService,
    @Inject(SharingService) private readonly sharing: SharingService,
    @Inject(ScheduledMessagesService) private readonly scheduledMessages: ScheduledMessagesService,
    @Inject(ReactionsService) private readonly reactions: ReactionsService,
    @Inject(MentionsService) private readonly mentions: MentionsService,
    @Inject(AssignmentViewService) private readonly assignments: AssignmentViewService,
    @Inject(MessageForwardService) private readonly forwarder: MessageForwardService,
    @Inject(MessageChangesService) private readonly changes: MessageChangesService,
    @Inject(HeldMessagesService) private readonly held: HeldMessagesService,
    @Inject(ConversationAttachmentsService) private readonly attachments: ConversationAttachmentsService,
    @Inject(LibraryService) private readonly library: LibraryService,
  ) {}

  @RequirePermission('inbox.read')
  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Req() req: AuthedRequest, @Query(new ZodValidationPipe(listConversationsQuerySchema)) q: ListConversationsQuery) {
    return this.inbox.list(accessOf(req), q);
  }

  /** Lo que la pantalla necesita para sus filtros. Declarada ANTES de `:id`. */
  @RequirePermission('inbox.read')
  @Get('options')
  @Header('Cache-Control', 'no-store')
  options(@Req() req: AuthedRequest) {
    return this.inbox.options(accessOf(req));
  }

  @RequirePermission('inbox.read')
  @Get(':id')
  @Header('Cache-Control', 'no-store')
  one(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.inbox.get(accessOf(req), id);
  }

  @RequirePermission('inbox.read')
  @Get(':id/messages')
  @Header('Cache-Control', 'no-store')
  messages(@Req() req: AuthedRequest, @Param('id', idParam) id: string, @Query(new ZodValidationPipe(messagesQuerySchema)) q: MessagesQuery) {
    return this.inbox.messages(accessOf(req), id, q);
  }

  /** «Asignación» (V24): quién la tiene y cómo le llegó, con quién está compartida y quién la tuvo antes (sin `inbox.view_all`, solo los pasos propios). */
  @RequirePermission('inbox.read')
  @Get(':id/assignment')
  @Header('Cache-Control', 'no-store')
  assignment(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.assignments.get(accessOf(req), id);
  }

  /** Pone la estrella de la persona que consulta en esta conversación (personal; repetirlo no cambia nada). */
  @RequirePermission('inbox.read')
  @Put(':id/favorite')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  favorite(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.inbox.setFavorite(accessOf(req), id, true);
  }

  /** Quita la estrella de la persona que consulta. */
  @RequirePermission('inbox.read')
  @Delete(':id/favorite')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  unfavorite(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.inbox.setFavorite(accessOf(req), id, false);
  }

  /** A quién se puede transferir o compartir, con su carga y si está en la cola. Solo para quien puede hacer alguna de las dos cosas con esa conversación. */
  @RequirePermission('inbox.read')
  @Get(':id/transfer-options')
  @Header('Cache-Control', 'no-store')
  transferOptions(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.sharing.options(accessOf(req), id);
  }

  /** Pasa la conversación (y el lead) a otra persona, que debe aceptarla; puede dejar a quien la tenía como colaborador. */
  @RequirePermission('inbox.transfer')
  @Post(':id/transfer')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  transfer(@Req() req: AuthedRequest, @Param('id', idParam) id: string, @Body(new ZodValidationPipe(transferSchema)) b: TransferDto) {
    return this.sharing.transfer(accessOf(req), id, b);
  }

  /** Da acceso a otra persona sin cambiar el dueño (con permiso de responder o solo de ver y dejar notas). */
  @RequirePermission('inbox.share')
  @Post(':id/share')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  share(@Req() req: AuthedRequest, @Param('id', idParam) id: string, @Body(new ZodValidationPipe(shareSchema)) b: ShareDto) {
    return this.sharing.share(accessOf(req), id, b);
  }

  /** Quita el acceso de un colaborador (su dueño, quien ve todo o la propia persona). */
  @RequirePermission('inbox.share')
  @Delete(':id/participants/:userId')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  revoke(@Req() req: AuthedRequest, @Param('id', idParam) id: string, @Param('userId', idParam) userId: string) {
    return this.sharing.revoke(accessOf(req), id, userId);
  }

  /**
   * Escribe al cliente. 409 `WINDOW_CLOSED` si pasaron las 24 h; el mensaje devuelto trae su estado (`queued`, `sent` o `failed`). Si la persona tiene la ventana para editar (ADR-83), lo que
   * vuelve es el mensaje EN ESPERA (`held: true`), que todavía no ha salido.
   */
  @RequirePermission('inbox.reply')
  @Post(':id/messages')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  reply(@Req() req: AuthedRequest, @Param('id', idParam) id: string, @Body(new ZodValidationPipe(replySchema)) b: ReplyDto) {
    return this.held.reply(accessOf(req), id, b);
  }

  /** Lo que está esperando su cuenta atrás o quedó sin enviar (ADR-83). */
  @RequirePermission('inbox.read')
  @Get(':id/held')
  @Header('Cache-Control', 'no-store')
  heldList(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.held.list(accessOf(req), id);
  }

  /** Empieza a editar: la cuenta se detiene. 409 `HELD_ALREADY_SENT` si ya salió. */
  @RequirePermission('inbox.reply')
  @Post(':id/held/:heldId/edit')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  heldEdit(@Req() req: AuthedRequest, @Param('id', idParam) id: string, @Param('heldId', idParam) heldId: string) {
    return this.held.startEdit(accessOf(req), id, heldId);
  }

  /** Guarda el texto corregido y vuelve a empezar la cuenta. */
  @RequirePermission('inbox.reply')
  @Patch(':id/held/:heldId')
  @Header('Cache-Control', 'no-store')
  heldSave(@Req() req: AuthedRequest, @Param('id', idParam) id: string, @Param('heldId', idParam) heldId: string, @Body(new ZodValidationPipe(heldTextSchema)) b: HeldTextDto) {
    return this.held.save(accessOf(req), id, heldId, b.text);
  }

  /** Deshace el envío (o descarta lo que no salió) y devuelve el texto. */
  @RequirePermission('inbox.reply')
  @Delete(':id/held/:heldId')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  heldDiscard(@Req() req: AuthedRequest, @Param('id', idParam) id: string, @Param('heldId', idParam) heldId: string) {
    return this.held.discard(accessOf(req), id, heldId);
  }

  /** Lo envía ya, sin esperar. */
  @RequirePermission('inbox.reply')
  @Post(':id/held/:heldId/send')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  heldSend(@Req() req: AuthedRequest, @Param('id', idParam) id: string, @Param('heldId', idParam) heldId: string) {
    return this.held.sendNow(accessOf(req), id, heldId);
  }

  /** Pide el teléfono al cliente con el botón «Compartir contacto» (ADR-81, 81.2): solo WhatsApp oficial, sin teléfono del contacto y dentro de las 24 h. */
  @RequirePermission('inbox.reply')
  @Post(':id/request-phone')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  requestPhone(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.outbound.requestPhone(accessOf(req), id);
  }

  /** Reacciona a un mensaje del cliente con un emoji (o quita la reacción con `null`). Dentro de las 24 h y solo en WhatsApp oficial; no crea un mensaje. */
  @RequirePermission('inbox.reply')
  @Put(':id/messages/:messageId/reaction')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  react(@Req() req: AuthedRequest, @Param('id', idParam) id: string, @Param('messageId', idParam) messageId: string, @Body(new ZodValidationPipe(reactionSchema)) b: ReactionDto) {
    return this.reactions.react(accessOf(req), id, messageId, b);
  }

  /**
   * Edita el texto de un mensaje que ya salió (solo WhatsApp por QR, quien lo escribió, 15 minutos). 409 `MESSAGE_CHANGE_UNSUPPORTED`, `EDIT_TOO_LATE`, `MESSAGE_DELETED`, `QR_SESSION_DOWN` o
   * `MESSAGE_CHANGE_FAILED`; 403 `NOT_AUTHOR`.
   */
  @RequirePermission('inbox.reply')
  @Patch(':id/messages/:messageId')
  @Header('Cache-Control', 'no-store')
  editMessage(@Req() req: AuthedRequest, @Param('id', idParam) id: string, @Param('messageId', idParam) messageId: string, @Body(new ZodValidationPipe(editMessageSchema)) b: EditMessageDto) {
    return this.changes.edit(accessOf(req), id, messageId, b.text);
  }

  /** «Eliminar para todos» (solo WhatsApp por QR, 2 días). El mensaje NO se borra de la base: queda marcado. Repetirlo da el mismo resultado. */
  @RequirePermission('inbox.reply')
  @Delete(':id/messages/:messageId')
  @Header('Cache-Control', 'no-store')
  deleteMessage(@Req() req: AuthedRequest, @Param('id', idParam) id: string, @Param('messageId', idParam) messageId: string) {
    return this.changes.remove(accessOf(req), id, messageId);
  }

  /** Cancelar el cambio que espera, o quitar el aviso de uno que no se pudo (ADR-84). Repetirlo no es un error. */
  @RequirePermission('inbox.reply')
  @Delete(':id/messages/:messageId/change')
  @Header('Cache-Control', 'no-store')
  cancelMessageChange(@Req() req: AuthedRequest, @Param('id', idParam) id: string, @Param('messageId', idParam) messageId: string) {
    return this.changes.cancel(accessOf(req), id, messageId);
  }

  /**
   * Reenvía un mensaje a otra conversación (la ve la persona y puede responder en ella). `Idempotency-Key` obligatoria (201 la primera vez; 200 si se repite igual). 409 `FORWARD_UNSUPPORTED`,
   * `FORWARD_FILE_UNAVAILABLE`, `CONTACT_OPTED_OUT`, `CHANNEL_NO_MEDIA` o `WINDOW_CLOSED`.
   */
  @RequirePermission('inbox.reply')
  @Post(':id/messages/:messageId/forward')
  @Header('Cache-Control', 'no-store')
  async forward(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response, @Param('id', idParam) id: string, @Param('messageId', idParam) messageId: string, @Headers('idempotency-key') key: string | undefined, @Body(new ZodValidationPipe(forwardSchema)) b: ForwardDto) {
    if (!key || !/^[A-Za-z0-9_.:-]{8,100}$/.test(key)) throw new ValidationError([{ path: 'Idempotency-Key', code: key ? 'invalid' : 'required', message: 'Envía una cabecera Idempotency-Key única por envío (8 a 100 caracteres)' }]);
    const out = await this.forwarder.forward(accessOf(req), id, messageId, key, b);
    res.status(out.created ? 201 : 200);
    return out.message;
  }

  /** Las plantillas que se pueden enviar en esta conversación (las de su conexión; las que no se pueden enviar vienen con el motivo). */
  @RequirePermission('inbox.reply')
  @Get(':id/templates')
  @Header('Cache-Control', 'no-store')
  templates(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.outbound.listTemplates(accessOf(req), id);
  }

  /** Los mensajes programados de la conversación (pendientes, y por 24 h los que no salieron con su motivo). */
  @RequirePermission('inbox.read')
  @Get(':id/scheduled')
  @Header('Cache-Control', 'no-store')
  scheduled(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.scheduledMessages.list(accessOf(req), id);
  }

  /** Programa un texto para que salga solo a una hora, dentro de la ventana de 24 h. 409 `SCHEDULE_OUTSIDE_WINDOW` / `SCHEDULE_LIMIT`, 400 si la hora no es futura. */
  @RequirePermission('inbox.reply')
  @Post(':id/scheduled')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  schedule(@Req() req: AuthedRequest, @Param('id', idParam) id: string, @Body(new ZodValidationPipe(createScheduledSchema)) b: CreateScheduledDto) {
    return this.scheduledMessages.create(accessOf(req), id, b);
  }

  /** Cancela un mensaje programado pendiente: quien lo programó, o quien ve todas las conversaciones. */
  @RequirePermission('inbox.reply')
  @Delete(':id/scheduled/:scheduledId')
  @Header('Cache-Control', 'no-store')
  cancelScheduled(@Req() req: AuthedRequest, @Param('id', idParam) id: string, @Param('scheduledId', idParam) scheduledId: string) {
    return this.scheduledMessages.cancel(accessOf(req), id, scheduledId);
  }

  /** «Enviar ahora»: saca un mensaje programado pendiente antes de su hora (v13 S2.4). Quien lo programó, o quien ve todas las conversaciones; sale con las reglas de responder. */
  @RequirePermission('inbox.reply')
  @Post(':id/scheduled/:scheduledId/send')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  sendScheduledNow(@Req() req: AuthedRequest, @Param('id', idParam) id: string, @Param('scheduledId', idParam) scheduledId: string) {
    return this.scheduledMessages.sendNow(accessOf(req), id, scheduledId);
  }

  /** Las respuestas rápidas que puede usar quien escribe, ya resueltas con los datos del contacto de esta conversación (M5.6b). */
  @RequirePermission('inbox.reply')
  @Get(':id/quick-replies')
  @Header('Cache-Control', 'no-store')
  quickReplies(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    const p = req.principal?.permissions;
    return this.outbound.listQuickReplies(accessOf(req), id, p?.has('library.read') === true ? { manage: p.has('library.manage') } : null);
  }

  /** Envía una plantilla aprobada, dentro o fuera de las 24 h. 400 si una variable no vale, 409 `TEMPLATE_NOT_AVAILABLE` si ya no se puede enviar. */
  @RequirePermission('inbox.reply')
  @Post(':id/template')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  async sendTemplate(@Req() req: AuthedRequest, @Param('id', idParam) id: string, @Body(new ZodValidationPipe(sendTemplateSchema)) b: SendTemplateDto) {
    const access = accessOf(req);
    let dto = b;
    // Una plantilla con archivo en el encabezado y sin archivo elegido usa el que tiene por defecto (ADR-86): se COPIA a un adjunto propio de la conversación, como al enviar desde la biblioteca.
    // Quien no ve la biblioteca no lo recibe: tendrá que subir uno (400 `TEMPLATE_MEDIA_REQUIRED`).
    const perms = req.principal?.permissions;
    if (b.header_attachment_id && b.header_asset_id) throw new ValidationError([{ path: 'header_asset_id', code: 'conflict', message: 'Elige un archivo subido o uno de la biblioteca, no los dos' }]);
    let assetId: string | null = b.header_asset_id ?? null;
    if (assetId && perms?.has('library.read') !== true) throw new ForbiddenError();
    if (!b.header_attachment_id && !assetId && perms?.has('library.read') === true) assetId = await this.outbound.defaultHeaderAsset(access, id, b.template_id);
    if (assetId) {
      const from = assetId;
      const att = await this.attachments.fromLibrary(access, id, () => this.library.readForSend({ manage: perms?.has('library.manage') === true }, from, id));
      const { header_asset_id: _unused, ...rest } = b;
      void _unused;
      dto = { ...rest, header_attachment_id: att.id };
    }
    return this.outbound.sendTemplate(access, id, dto);
  }

  /** Envía un adjunto ya subido (M5.6d): un mensaje cuyo contenido es el archivo. Un adjunto por mensaje. */
  @RequirePermission('inbox.reply')
  @Post(':id/media')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  sendMedia(@Req() req: AuthedRequest, @Param('id', idParam) id: string, @Body(new ZodValidationPipe(sendMediaSchema)) b: SendMediaDto) {
    return this.outbound.sendMedia(accessOf(req), id, b);
  }

  /** Personas a las que se puede mencionar en una nota de esta conversación; las que aún no la ven vienen desactivadas (F1, ADR-57). */
  @RequirePermission('inbox.reply')
  @Get(':id/mention-options')
  @Header('Cache-Control', 'no-store')
  mentionOptions(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.mentions.options(accessOf(req), id);
  }

  /** Nota interna: nunca sale al cliente. */
  @RequirePermission('inbox.reply')
  @Post(':id/notes')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  note(@Req() req: AuthedRequest, @Param('id', idParam) id: string, @Body(new ZodValidationPipe(noteSchema)) b: NoteDto) {
    return this.outbound.note(accessOf(req), id, b);
  }

  @RequirePermission('inbox.reply')
  @Post(':id/accept')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  accept(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.inbox.accept(accessOf(req), id);
  }

  /** Quien ve todo toma una conversación sin asignar. */
  @RequirePermission('inbox.reply')
  @Post(':id/take')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  take(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.inbox.take(accessOf(req), id);
  }

  /**
   * Asigna o cambia el departamento de una conversación (V24): solo el administrador. No reparte ni cambia dueño, estado ni cronómetros. 404 `QUEUE_NOT_FOUND` si el departamento
   * no existe, está archivado o es de otra empresa; `warning: OWNER_NOT_IN_QUEUE` si quien la tiene no pertenece a él.
   */
  @RequirePermission('inbox.set_queue')
  @Put(':id/queue')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  setQueue(@Req() req: AuthedRequest, @Param('id', idParam) id: string, @Body(new ZodValidationPipe(setQueueSchema)) b: SetQueueDto) {
    return this.inbox.setQueue(accessOf(req), id, b.queue_id);
  }

  /** Elimina la conversación (borrado lógico, ADR-63): solo el administrador; queda auditado y los mensajes se conservan. */
  @RequirePermission('conversations.delete')
  @Delete(':id')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  remove(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.inbox.remove(accessOf(req), id);
  }

  @RequirePermission('inbox.reply')
  @Post(':id/close')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  close(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.inbox.close(accessOf(req), id);
  }

  @RequirePermission('inbox.reply')
  @Post(':id/read')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  read(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.inbox.markRead(accessOf(req), id);
  }
}

/**
 * Mensajes programados de TODAS las conversaciones que la persona ve (M5.10). Cancelar sigue siendo `DELETE /conversations/:id/scheduled/:scheduledId`. Ver exige `inbox.read`; el
 * alcance es el de la bandeja (sin `inbox.view_all`, solo lo asignado o compartido). `no-store`: lleva textos y nombres de clientes.
 */
@Controller('scheduled')
export class ScheduledController {
  constructor(@Inject(ScheduledMessagesService) private readonly scheduledMessages: ScheduledMessagesService) {}

  @RequirePermission('inbox.read')
  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Req() req: AuthedRequest, @Query(new ZodValidationPipe(listScheduledQuerySchema)) q: ListScheduledQuery) {
    return this.scheduledMessages.listAll(accessOf(req), q);
  }
}

/** La ventana para editar antes de enviar de quien pregunta, en la empresa en la que está (ADR-83). Es personal: nadie cambia la de otro. */
@Controller('me/send-delay')
export class SendDelayController {
  constructor(@Inject(HeldMessagesService) private readonly held: HeldMessagesService) {}

  @RequirePermission('inbox.reply')
  @Get()
  @Header('Cache-Control', 'no-store')
  get(@Req() req: AuthedRequest) {
    return this.held.preference(accessOf(req));
  }

  @RequirePermission('inbox.reply')
  @Put()
  @Header('Cache-Control', 'no-store')
  set(@Req() req: AuthedRequest, @Body(new ZodValidationPipe(sendDelaySchema)) b: SendDelayDto) {
    return this.held.setPreference(accessOf(req), b.seconds);
  }
}

/** Acciones sobre un mensaje concreto. */
@Controller('messages')
export class MessagesController {
  constructor(@Inject(OutboundService) private readonly outbound: OutboundService) {}

  /** Vuelve a intentar un mensaje que falló. */
  @RequirePermission('inbox.reply')
  @Post(':id/retry')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  retry(@Req() req: AuthedRequest, @Param('id', idParam) id: string) {
    return this.outbound.retry(accessOf(req), id);
  }
}

/**
 * `GET /v1/contacts/:contactId/conversation` (v11, S2): a qué conversación lleva el icono «Mensaje» de las tarjetas y filas de contactos. Vive en el módulo del Inbox porque la regla
 * (qué conversación y cuáles puede ver la persona) es suya. `inbox.read`; sin conversación visible, 404 `NO_CONVERSATION` igual que un contacto inexistente.
 */
@Controller('contacts')
export class ContactConversationController {
  constructor(
    @Inject(InboxService) private readonly inbox: InboxService,
    @Inject(ConversationStartService) private readonly starter: ConversationStartService,
  ) {}

  /** Por qué conexiones se le puede escribir primero a este contacto y cómo (ADR-85). */
  @RequirePermission('inbox.reply')
  @Get(':contactId/conversation/start-options')
  @Header('Cache-Control', 'no-store')
  startOptions(@Req() req: AuthedRequest, @Param('contactId', idParam) contactId: string) {
    return this.starter.options(startAccessOf(req), contactId);
  }

  /** Las plantillas aprobadas de una de esas conexiones. */
  @RequirePermission('inbox.reply')
  @Get(':contactId/conversation/templates')
  @Header('Cache-Control', 'no-store')
  startTemplates(@Req() req: AuthedRequest, @Param('contactId', idParam) contactId: string, @Query(new ZodValidationPipe(startTemplatesQuerySchema)) q: StartTemplatesQuery) {
    return this.starter.templatesFor(startAccessOf(req), contactId, q.channel_id);
  }

  /**
   * Escribirle primero (ADR-85). `Idempotency-Key` obligatoria (201 la primera vez; 200 si se repite). 409 `CONTACT_OPTED_OUT`, `CONTACT_NO_PHONE`, `CHANNEL_UNSUPPORTED`, `CHANNEL_DISABLED`,
   * `QR_SESSION_DOWN`, `WINDOW_CLOSED`, `TEMPLATE_UNSUPPORTED`, `CONVERSATION_ALREADY_OPEN` o `CONVERSATION_ATTENDED`; 403 `CHANNEL_NOT_YOURS`.
   */
  @RequirePermission('inbox.reply')
  @Post(':contactId/conversation/start')
  @Header('Cache-Control', 'no-store')
  async start(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response, @Param('contactId', idParam) contactId: string, @Headers('idempotency-key') key: string | undefined, @Body(new ZodValidationPipe(startConversationSchema)) b: StartConversationDto) {
    if (!key || !/^[A-Za-z0-9_.:-]{8,100}$/.test(key)) throw new ValidationError([{ path: 'Idempotency-Key', code: key ? 'invalid' : 'required', message: 'Envía una cabecera Idempotency-Key única por envío (8 a 100 caracteres)' }]);
    const out = await this.starter.start(startAccessOf(req), contactId, b, key);
    res.status(out.repeated ? 200 : 201);
    return { conversation_id: out.conversation_id, message: out.message };
  }

  @RequirePermission('inbox.read')
  @Get(':contactId/conversation')
  @Header('Cache-Control', 'no-store')
  conversation(@Req() req: AuthedRequest, @Param('contactId', idParam) contactId: string) {
    return this.inbox.conversationOfContact(accessOf(req), contactId);
  }
}
