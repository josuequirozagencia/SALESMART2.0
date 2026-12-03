/** Fecha y hora de la cita como la lee el cliente, en la zona horaria de la empresa («martes 24 de octubre a las 15:30»). */
export function formatWhen(at: Date, timeZone: string): string {
  const { fecha, hora } = whenParts(at, timeZone);
  return `${fecha} a las ${hora}`;
}
/** El día («martes 24 de octubre») y la hora («15:30») de una cita en la zona de la empresa. */
export function whenParts(at: Date, timeZone: string): { fecha: string; hora: string } {
  return {
    fecha: new Intl.DateTimeFormat('es-EC', { timeZone, weekday: 'long', day: 'numeric', month: 'long' }).format(at),
    hora: new Intl.DateTimeFormat('es-EC', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at),
  };
}
