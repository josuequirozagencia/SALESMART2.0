import { Module } from '@nestjs/common';
import { RealtimeModule } from '../realtime';
import { AttachmentsModule } from '../attachments';
import { ChannelsModule } from '../channels';
import { ContactsModule } from '../contacts';
import { ConversationsModule } from '../conversations';
import { NotificationsModule } from '../notifications';
import { OpportunitiesModule } from '../opportunities';
import { OrganizationsModule } from '../organizations';
import { QrModule } from '../qr';
import { QueuesModule } from '../queues';
import { QuickRepliesModule } from '../quick-replies';
import { SlaModule } from '../sla';
import { SocialModule } from '../social';
import { TagsModule } from '../tags';
import { TemplatesModule } from '../templates';
import { AssignmentViewService } from './assignment.view.service';
import { AutoCloseService } from './auto-close.service';
import { AttachmentsController, ConversationAttachmentsController } from './conversation-attachments.controller';
import { ConversationAttachmentsService } from './conversation-attachments.service';
import { ConversationStartService } from './conversation-start.service';
import { ContactConversationController, InboxController, MessagesController, ScheduledController, SendDelayController } from './inbox.controller';
import { HeldMessagesJob } from './held-messages.job';
import { MessageChangesJob } from './message-changes.job';
import { HeldMessagesService } from './held-messages.service';
import { InboxService } from './inbox.service';
import { MentionsService } from './mentions.service';
import { MessageChangesService } from './message-changes.service';
import { MessageForwardService } from './message-forward.service';
import { MessageQuotesService } from './message-quotes.service';
import { OutboundDispatcher } from './outbound-dispatcher.service';
import { OutboundJob } from './outbound.job';
import { LibraryModule } from '../library';
import { OutboundService } from './outbound.service';
import { OwnerReleaseService } from './owner-release.service';
import { QuickReplySendService } from './quick-reply-send.service';
import { ReactionsService } from './reactions.service';
import { ReassignService } from './reassign.service';
import { ScheduledMessagesJob } from './scheduled-messages.job';
import { ScheduledMessagesService } from './scheduled-messages.service';
import { SharingService } from './sharing.service';
import { SlaSweepJob } from './sla-sweep.job';

/**
 * Inbox (M5.4, ADR-16/50): la bandeja de conversaciones, responder al cliente por WhatsApp y las notas internas. Va aparte de `conversations` (que solo recibe lo que
 * entra por los canales) porque envía por el proveedor de `channels`, que a su vez usa `conversations`: así no hay dependencias en círculo.
 */
@Module({
  imports: [AttachmentsModule, LibraryModule, QrModule, ChannelsModule, ContactsModule, ConversationsModule, NotificationsModule, OpportunitiesModule, OrganizationsModule, QueuesModule, QuickRepliesModule, RealtimeModule, SlaModule, SocialModule, TagsModule, TemplatesModule],
  controllers: [InboxController, ContactConversationController, MessagesController, ScheduledController, SendDelayController, ConversationAttachmentsController, AttachmentsController],
  providers: [ConversationStartService, MessageChangesService, MessageForwardService, QuickReplySendService, AssignmentViewService, MessageQuotesService, ConversationAttachmentsService, OwnerReleaseService, ReactionsService, MentionsService, InboxService, OutboundService, SharingService, OutboundDispatcher, OutboundJob, ReassignService, AutoCloseService, SlaSweepJob, ScheduledMessagesService, ScheduledMessagesJob, HeldMessagesService, HeldMessagesJob, MessageChangesJob],
  exports: [OwnerReleaseService, OutboundJob, OutboundDispatcher, ReassignService, AutoCloseService, SlaSweepJob, ScheduledMessagesService, ScheduledMessagesJob, HeldMessagesService, HeldMessagesJob, MessageChangesService, MessageChangesJob],
})
export class InboxModule {}
