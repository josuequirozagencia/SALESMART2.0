export { ConversationsModule } from './conversations.module';
export { DEFAULT_PHONE_REQUEST_TEXT, MAX_PHONE_REQUEST_TEXT, PhoneRequestService, type PhoneRequestSettingsView } from './phone-request.service';
export { AutoMessagesService, AUTO_MESSAGE_MAX_AGE_MS, type AutoMessageKind } from './auto-messages.service';
export { ConversationsService, type IngestOptions, type IngestResult, type StatusResult, type ReactionResult } from './conversations.service';
export { conversationVisibleTo } from './visibility';
export type { InboundKind, NormalizedSocialSender, NormalizedMedia, NormalizedMessage, NormalizedReferral, DeliveryState, NormalizedStatus, NormalizedReaction, NormalizedEdit, NormalizedIdentityChange, NormalizedInboundEvent } from './normalized';
export { DEPENDENCY_WAIT_MS, PREVIOUS_FAILED_TEXT, previousMessageFailed, previousMessagePending } from './message-dependencies';
export { allowsHumanAgent, DAY_MS, hasWindow, HUMAN_AGENT_MS, networkOf, NEW_SOCIAL_PEER, sendPolicy, supportsTemplates, supportsTemplateSend, windowClosedText, type SendPolicy, type SocialNetwork } from './channel-capabilities';
