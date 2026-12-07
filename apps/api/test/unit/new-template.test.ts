// ADR-82 82.4a — Las reglas de una plantilla nueva antes de mandarla a Meta (función pura).
import { describe, expect, it } from 'vitest';
import { createTemplateSchema, pendingTemplate, validateNewTemplate, type CreateTemplateDto } from '../../src/modules/templates';

const base: CreateTemplateDto = { name: 'recordatorio', language: 'es', category: 'utility', body: { text: 'Hola, te esperamos.', examples: [] }, buttons: [] };
const check = (over: Partial<CreateTemplateDto>) => validateNewTemplate({ ...base, ...over });
const paths = (over: Partial<CreateTemplateDto>): string[] => {
  const r = check(over);
  return r.ok ? [] : r.errors.map((e) => e.path);
};

describe('reglas de una plantilla nueva', () => {
  it('una mínima pasa; lo vacío (encabezado y pie) no viaja', () => {
    expect(check({ header: { text: '  ' }, footer: '' })).toEqual({ ok: true, value: { name: 'recordatorio', language: 'es', category: 'utility', header: null, body: { text: 'Hola, te esperamos.', examples: [] }, footer: null, buttons: [] } });
  });

  it('el nombre: minúsculas, números y guion bajo, empezando por letra', () => {
    for (const name of ['Recordatorio', 'con espacio', '1_numero', 'acentó', '']) expect(paths({ name }), name).toEqual(['name']);
  });

  it('las variables van con número, seguidas desde {{1}}, con un ejemplo cada una y sin abrir ni cerrar el mensaje', () => {
    expect(check({ body: { text: 'Hola {{1}}, tu cita es el {{2}}.', examples: ['Ana', 'lunes', 'sobra'] } })).toMatchObject({ ok: true, value: { body: { examples: ['Ana', 'lunes'] } } });
    for (const text of ['Hola {{nombre}}.', 'Hola {{2}}.', 'Hola {{1}} y {{3}}.', 'Hola {{ }} fin', 'Llaves }} sueltas']) expect(paths({ body: { text, examples: ['a', 'b', 'c'] } }), text).toEqual(['body.text']);
    expect(paths({ body: { text: '{{1}} te saluda', examples: ['Ana'] } })).toEqual(['body.text']);
    expect(paths({ body: { text: 'Te saluda {{1}}', examples: ['Ana'] } })).toEqual(['body.text']);
    expect(paths({ body: { text: 'Hola {{1}} y {{2}}.', examples: ['Ana'] } })).toEqual(['body.examples.1']);
    expect(paths({ body: { text: 'Hola {{1}}.', examples: ['dos\nlíneas'] } })).toEqual(['body.examples.0']);
  });

  it('el cuerpo admite saltos de línea, no tabulaciones ni huecos grandes ni más de 1024 caracteres', () => {
    expect(check({ body: { text: 'Hola.\r\n\r\nSegundo párrafo.', examples: [] } })).toMatchObject({ ok: true, value: { body: { text: 'Hola.\n\nSegundo párrafo.' } } });
    for (const text of ['', 'Con\ttabulación', 'a\n\n\nb', 'a    b', 'x'.repeat(1025)]) expect(paths({ body: { text, examples: [] } }), JSON.stringify(text.slice(0, 10))).toEqual(['body.text']);
  });

  it('encabezado de una línea con a lo sumo una variable (con su ejemplo); pie sin variables', () => {
    expect(paths({ header: { text: 'Para {{1}}' } })).toEqual(['header.example']);
    expect(paths({ header: { text: '{{1}} y {{2}}' } })).toEqual(['header.text']);
    expect(paths({ header: { text: 'x'.repeat(61) } })).toEqual(['header.text']);
    expect(paths({ footer: 'Hasta {{1}}' })).toEqual(['footer']);
    expect(paths({ footer: 'dos\nlíneas' })).toEqual(['footer']);
  });

  it('botones: hasta tres, con dirección https o teléfono con código de país; las respuestas rápidas van primero', () => {
    const r = check({ buttons: [{ type: 'url', text: 'Ver', url: 'https://ejemplo.test/a' }, { type: 'quick_reply', text: 'Sí' }, { type: 'phone', text: 'Llamar', phone: '+593 98 765 4321' }] });
    expect(r).toMatchObject({ ok: true, value: { buttons: [{ type: 'quick_reply' }, { type: 'url' }, { type: 'phone', phone: '+593987654321' }] } });
    expect(paths({ buttons: [{ type: 'url', text: 'Ver', url: 'http://ejemplo.test' }] })).toEqual(['buttons.0.url']);
    expect(paths({ buttons: [{ type: 'phone', text: 'Llamar', phone: '0987654321' }] })).toEqual(['buttons.0.phone']);
    expect(paths({ buttons: [{ type: 'quick_reply', text: 'Sí' }, { type: 'quick_reply', text: 'sí' }] })).toEqual(['buttons.1.text']);
    expect(paths({ buttons: Array.from({ length: 4 }, (_, i) => ({ type: 'quick_reply' as const, text: `R${i}` })) })).toEqual(['buttons']);
  });

  it('«Compartir contacto» (ADR-81, 81.3): texto fijo de Meta, sin valores, uno solo, junto a los demás botones', () => {
    const r = check({ buttons: [{ type: 'request_contact', text: 'lo que escriba' }, { type: 'quick_reply', text: 'Sí' }] });
    expect(r).toMatchObject({ ok: true, value: { buttons: [{ type: 'quick_reply', text: 'Sí' }, { type: 'request_contact', text: 'Compartir contacto', url: null, phone: null }] } });
    expect(check({ buttons: [{ type: 'request_contact', text: '' }] }).ok).toBe(true);
    expect(paths({ buttons: [{ type: 'request_contact', text: '' }, { type: 'request_contact', text: '' }] })).toEqual(['buttons.1.type']);
  });

  it('la forma de entrada es cerrada y los idiomas, una lista', () => {
    expect(createTemplateSchema.safeParse({ ...base, extra: 1 }).success).toBe(false);
    expect(createTemplateSchema.safeParse({ ...base, language: 'xx' }).success).toBe(false);
    expect(createTemplateSchema.safeParse({ ...base, category: 'authentication' }).success).toBe(false);
  });

  it('recién creada queda «en revisión» con sus ejemplos', () => {
    const r = check({ header: { text: 'Para {{1}}', example: 'Ana' }, body: { text: 'Código {{1}} listo.', examples: ['A1'] } });
    if (!r.ok) throw new Error('debía pasar');
    expect(pendingTemplate(r.value, { externalId: 'x1', status: 'pending', category: 'utility' })).toMatchObject({ status: 'pending', header: { examples: { '1': 'Ana' } }, body: { examples: { '1': 'A1' } } });
  });
});
