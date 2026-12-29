import { describe, expect, it } from 'vitest';
import { AGENDA_INTENT_MESSAGES, talksAboutAppointment, wantsAppointmentChange } from '../../src/modules/ai/tools/agenda-intent';

describe('¿el cliente quiere cambiar una cita que ya tiene?', () => {
  it.each(['Quiero reprogramar la reunión', 'me ayudas a reagendar', '¿Puedo re-agendar?', 'Cámbiame la cita para mañana', '¿Se puede mover mi cita?', 'Quisiera cambiar la hora', 'No puedo a esa hora', 'mañana no voy a poder ir', 'Cancela mi cita', 'hay que posponerla'])('sí: «%s»', (t) => expect(wantsAppointmentChange([t])).toBe(true));
  it.each(['Hola', '10:45', 'Quiero agendar una cita', '¿Qué precio tiene?', 'Mi correo es ana@x.test, para la cita', 'Quiero cambiar de plan', '¿A qué hora abren?', 'mi móvil sirve para la videollamada?'])('no: «%s»', (t) => expect(wantsAppointmentChange([t])).toBe(false));

  it('el pedido sigue valiendo en los mensajes siguientes, hasta que queda atrás', () => {
    expect(wantsAppointmentChange(['Quiero reprogramar', 'No puedo', '10:45'])).toBe(true);
    expect(wantsAppointmentChange(['Quiero reprogramar', '10:45', '10:45', '11', '12', '5 de enero 10 am', 'mejor a las 3 p.m.', 'sí', 'mañana en la tarde'])).toBe(true);
    expect(wantsAppointmentChange(['Quiero reprogramar', ...Array.from({ length: AGENDA_INTENT_MESSAGES }, () => 'Cuéntame de la garantía')])).toBe(false);
  });
});

describe('¿se está hablando de una cita?', () => {
  it.each(['Quiero agendar', 'Necesito una cita', 'me gustaría tener una reunión', 'Quiero reprogramar'])('sí: «%s»', (t) => expect(talksAboutAppointment([t])).toBe(true));
  it.each(['Hola', 'Cuéntame sobre la garantía', '¿Qué precio tiene?'])('no: «%s»', (t) => expect(talksAboutAppointment([t])).toBe(false));
});
