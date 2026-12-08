/**
 * Copiar un texto al portapapeles. Usa la API del navegador y, si no está (página sin HTTPS, navegadores antiguos, permiso negado), el método clásico con un campo oculto.
 * Devuelve si se copió.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    /* sin API o sin permiso: se intenta a la antigua */
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '0';
  area.style.left = '0';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
  }
}
