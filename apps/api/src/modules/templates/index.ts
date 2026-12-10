export { TemplatesModule } from './templates.module';
export { TemplatesService, STALE_MS, type TemplateView, type TemplateList, type TemplateChannel, type SyncSummary } from './templates.service';
export { validateNewTemplate, pendingTemplate, TEMPLATE_LIMITS } from './new-template';
export { createTemplateSchema, type CreateTemplateDto } from './templates.dto';
export { TEMPLATE_LANGUAGES } from './template-languages';
export { TemplatesSyncJob } from './templates-sync.job';
export { analyze, checkHeaderFile, headerMediaLabel, headerMediaOf, checkValue, prepare, renderedText, variablesOf, keysIn, type Analysis, type HeaderMedia, type Prepared, type RenderedTemplate, type TemplateVariable, type VariablePart } from './template-model';
