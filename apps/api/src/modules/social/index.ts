export { SocialModule } from './social.module';
export { SocialConnectionService, SOCIAL_CALLBACK_PATH, SOCIAL_SERVICE, type SocialOverview, type SocialAccountView, type SocialOutcome } from './social-connection.service';
export { SOCIAL_PROVIDER, SOCIAL_PLATFORMS, SocialError, NoSocialProvider, type SocialMessagingProvider, type SocialPlatform, type SocialAccountInfo, type SocialErrorCode, type WhatsappOnboarding } from './social.ports';
export { FakeSocialProvider } from './social.fake';
export { ZernioProvider } from './zernio.provider';
