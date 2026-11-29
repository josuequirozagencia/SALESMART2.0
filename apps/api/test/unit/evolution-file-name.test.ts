import { describe, expect, it } from 'vitest';
import { ACCEPTED_MIMES, outboundKind } from '../../src/modules/attachments/attachment-rules';
import { evolutionFile } from '../../src/modules/qr/evolution-file-name';

describe('nombre de archivo para Evolution', () => {
  it('toda imagen sale como JPEG con «.jpg», tenga o no extensión', () => {
    const cases: Array<[string | null, string]> = [['UÑAS', 'UÑAS.jpg'], ['ALTAR', 'ALTAR.jpg'], ['favicon.png', 'favicon.jpg'], ['foto.JPEG', 'foto.jpg'], ['Promo 2.0', 'Promo 2.0.jpg'], ['.png', 'imagen.jpg'], [null, 'imagen.jpg'], ['  ', 'imagen.jpg']];
    for (const [name, expected] of cases) expect(evolutionFile('image', 'image/png', name), String(name)).toEqual({ fileName: expected, mimeType: 'image/jpeg' });
  });

  it('videos y documentos: se conserva el nombre si su extensión corresponde y se añade si falta o no corresponde', () => {
    expect(evolutionFile('document', 'application/pdf', 'lista.PDF').fileName).toBe('lista.PDF');
    expect(evolutionFile('document', 'application/pdf', 'Lista de precios').fileName).toBe('Lista de precios.pdf');
    expect(evolutionFile('document', 'application/pdf', 'lista.docx').fileName).toBe('lista.docx.pdf');
    expect(evolutionFile('document', 'text/plain', 'datos.csv').fileName).toBe('datos.csv');
    expect(evolutionFile('document', 'text/plain', null).fileName).toBe('documento.txt');
    expect(evolutionFile('video', 'video/mp4', 'Demo').fileName).toBe('Demo.mp4');
    expect(evolutionFile('video', 'video/3gpp', null).fileName).toBe('video.3gp');
  });

  it('una foto como archivo conserva su formato y recibe su extensión si le falta', () => {
    expect(evolutionFile('document', 'image/jpeg', 'UÑAS')).toEqual({ fileName: 'UÑAS.jpg', mimeType: 'image/jpeg' });
    expect(evolutionFile('document', 'image/jpeg', 'a.jpeg').fileName).toBe('a.jpeg');
    expect(evolutionFile('document', 'image/png', 'logo.png')).toEqual({ fileName: 'logo.png', mimeType: 'image/png' });
    expect(evolutionFile('document', 'image/png', 'LOGO')).toEqual({ fileName: 'LOGO.png', mimeType: 'image/png' });
  });

  it('un tipo desconocido se deja como está', () => {
    expect(evolutionFile('document', 'application/x-raro', 'a.raro')).toEqual({ fileName: 'a.raro', mimeType: 'application/x-raro' });
  });

  it('con cada tipo que se puede subir, el nombre resultante termina en una extensión conocida', () => {
    for (const type of ACCEPTED_MIMES) {
      const kind = outboundKind(type);
      if (kind !== 'image' && kind !== 'video' && kind !== 'document') continue;
      for (const name of ['UÑAS', 'archivo.xyz', null]) {
        const out = evolutionFile(kind, type, name);
        expect(out.fileName, `${type} ${String(name)}`).toMatch(/.(jpg|mp4|3gp|pdf|doc|xls|ppt|docx|xlsx|pptx|txt)$/);
      }
    }
  });
});
