import { describe, expect, it } from 'vitest';
import { asksForMeetingLink, givesMeetingLink, meetingGuidance, withMeetingLink, type MeetingItem } from '../../src/modules/ai/tools/meeting-link';

const URL = 'https://meet.google.com/abc-defg-hij';
const item = (o: Partial<MeetingItem> = {}): MeetingItem => ({ typeName: 'Reunión virtual', when: 'lunes, 4 de enero (2027-01-04) a las 10:45', whenText: 'lunes, 4 de enero a las 10:45', url: URL, state: 'ready', ...o });

describe('¿el cliente pide el enlace de su reunión?', () => {
  it.each(['Puedes enviarme el enlace de la reunión', '¿Me pasas el link?', 'perdí el enlace', 'No encuentro el link de la videollamada', 'Cuál es el enlace para conectarme', 'el link del meet por favor', '¿Me reenvías el enlace?', 'aún no tengo el link'])('sí: «%s»', (t) => expect(asksForMeetingLink(t)).toBe(true));
  it.each(['Hola', 'Envíame el link de pago', 'pásame el enlace de la página', 'mándame el link del catálogo', 'Ya tengo el enlace de la reunión, gracias', 'Quiero cambiar mi reunión'])('no: «%s»', (t) => expect(asksForMeetingLink(t)).toBe(false));
});

describe('lo que se le dice al modelo', () => {
  it('sin videollamadas no agrega nada; con ellas da el enlace o dice que no está', () => {
    expect(meetingGuidance([])).toBe('');
    expect(meetingGuidance([item()])).toContain(`«Reunión virtual», lunes, 4 de enero (2027-01-04) a las 10:45: ${URL}`);
    expect(meetingGuidance([item({ url: null, state: 'pending' })])).toContain('todavía se está creando');
    expect(meetingGuidance([item({ url: null, state: 'failed' })])).toContain('no se pudo crear');
  });
});

describe('el servidor garantiza el enlace', () => {
  const ask = 'Puedes enviarme el enlace de la reunión';
  it('lo agrega solo si lo pidió y la respuesta no lo trae', () => {
    expect(withMeetingLink(['Claro.', 'Aquí va.'], ask, [item()])).toEqual(['Claro.', `Aquí va.\n\nEste es el enlace de tu videollamada: ${URL}`]);
    expect(withMeetingLink([`Es ${URL}`], ask, [item()])).toEqual([`Es ${URL}`]);
    expect(withMeetingLink(['Hola'], 'Hola', [item()])).toEqual(['Hola']);
    expect(withMeetingLink([], ask, [item()])).toEqual([]);
    expect(withMeetingLink(['No está listo.'], ask, [item({ url: null, state: 'pending' })])).toEqual(['No está listo.']);
  });
  it('con varias, da la próxima y dice cuál es', () => {
    const second = item({ url: 'https://meet.google.com/zzz-zzzz-zzz', whenText: 'martes, 5 de enero a las 9:00' });
    expect(withMeetingLink(['Claro.'], ask, [item(), second])[0]).toContain(`del lunes, 4 de enero a las 10:45: ${URL}`);
    expect(givesMeetingLink([`Es ${second.url!}`], [item(), second])).toBe(true);
    expect(givesMeetingLink(['No lo tengo'], [item(), second])).toBe(false);
  });
});
