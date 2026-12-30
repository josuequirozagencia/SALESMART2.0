export { AppointmentsModule } from './appointments.module';
export { AppointmentAssignmentService, type AppointmentTarget, type AssignAppointmentResult, type AssignRefusal } from './appointment-assignment.service';
export { AiBookingService, AI_SLOT_LIMIT, AI_MAX_DAYS, AI_VIDEO_WAIT_MS, type AiAgendaSetting, type AiBookResult, type AiCancelResult, type AiContactAppointment, type AiContactMeeting, type AiRefusal, type AiRefused, type AiRescheduleResult, type AiSlotsResult } from './ai-booking.service';
export { FormBookingService, formBookingKey, type FormAgenda, type FormBooked, type FormAgendaInfo } from './form-booking.service';
export { formatWhen, whenParts } from './appointment-text';
export { AppointmentConfirmationsJob, AppointmentEmailsJob, AppointmentRemindersJob } from './appointments.job';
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
