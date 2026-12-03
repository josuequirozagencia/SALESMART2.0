export { ConversationsModule } from './conversations.module';
export { AutoMessagesService, AUTO_MESSAGE_MAX_AGE_MS, type AutoMessageKind } from './auto-messages.service';
export { ConversationsService, type IngestOptions, type IngestResult, type StatusResult, type ReactionResult } from './conversations.service';
export { conversationVisibleTo } from './visibility';
export type { InboundKind, NormalizedMedia, NormalizedMessage, NormalizedReferral, DeliveryState, NormalizedStatus, NormalizedReaction, NormalizedEdit, NormalizedIdentityChange, NormalizedInboundEvent } from './normalized';
export { PREVIOUS_FAILED_TEXT, previousMessageFailed } from './message-dependencies';
