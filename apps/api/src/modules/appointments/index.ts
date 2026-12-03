export { AppointmentsModule } from './appointments.module';
export { AppointmentAssignmentService, type AppointmentTarget, type AssignAppointmentResult, type AssignRefusal } from './appointment-assignment.service';
export { formatWhen, whenParts } from './appointment-text';
export { AppointmentConfirmationsJob, AppointmentRemindersJob } from './appointments.job';
export {
  AppointmentsService,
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
