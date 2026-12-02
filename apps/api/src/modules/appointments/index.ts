export { AppointmentsModule } from './appointments.module';
export { AppointmentConfirmationsJob, AppointmentRemindersJob } from './appointments.job';
export {
  AppointmentsService,
  formatWhen,
  whenParts,
  reminderText,
  CONFIRMATION_DEFAULT,
  CONFIRMATION_DEFAULT_VIDEO,
  CONFIRMATION_WAIT_MS,
  REMINDER_LIMIT,
  REMINDER_LIMIT_EXTENDED,
  REMINDER_MAX_LATE_MS,
  type AppointmentView,
  type AppointmentList,
  type AppointmentOptions,
  type AppointmentScope,
  type ReminderView,
} from './appointments.service';
