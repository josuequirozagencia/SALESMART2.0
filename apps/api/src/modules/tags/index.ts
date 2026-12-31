export { TagsModule } from './tags.module';
export { SystemTagsService, isRuleTag, SYSTEM_TAGS, type MarkableTagKey, type SystemTagKey, type TagView } from './system-tags.service';
export { ContactTaggingService } from './contact-tagging.service';
export { tagIdsSchema } from './tags.dto';
export { TagChangeBus, type TagChange, type TagChangeListener, type TagChangeOrigin, type TagDeleted, type TagDeletedListener } from './tag-change.bus';
