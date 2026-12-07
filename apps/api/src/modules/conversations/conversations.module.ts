import { Module } from '@nestjs/common';
import { AttributionModule } from '../attribution';
import { ContactsModule } from '../contacts';
import { EventsModule } from '../events';
import { QueuesModule } from '../queues';
import { RealtimeModule } from '../realtime';
import { SlaModule } from '../sla';
import { TagsModule } from '../tags';
import { AutoMessagesService } from './auto-messages.service';
import { PhoneRequestService } from './phone-request.service';
import { ConversationsService } from './conversations.service';

/** Conversaciones y mensajes (M5.2, ADR-50). La bandeja con sus pantallas y permisos llega en M5.4; por ahora solo recibe lo que entra por los canales. */
@Module({ imports: [AttributionModule.register(), ContactsModule, EventsModule, QueuesModule, RealtimeModule, SlaModule, TagsModule], providers: [AutoMessagesService, ConversationsService, PhoneRequestService], exports: [ConversationsService, PhoneRequestService] })
export class ConversationsModule {}
