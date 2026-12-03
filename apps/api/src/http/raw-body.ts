import type { NextFunction, Request, Response } from 'express';

/**
 * Lector de cuerpo CRUDO para rutas cuya firma se calcula sobre los bytes exactos (webhooks de Meta, M5.2). Va ANTES del lector JSON de Nest: deja el cuerpo
 * como `Buffer` en `req.body` y marca la petición como ya leída para que nadie lo reinterprete (reordenar o reformatear el JSON invalidaría la firma).
 * Solo actúa sobre POST a las rutas indicadas (texto exacto o patrón, para las que llevan un identificador); límite de tamaño estricto (413 JSON estándar, sin leer el resto).
 */
export function rawBodyFor(paths: readonly (string | RegExp)[], limitBytes: number) {
  const exact = new Set(paths.filter((p): p is string => typeof p === 'string'));
  const patterns = paths.filter((p): p is RegExp => p instanceof RegExp);
  return (req: Request & { requestId?: string; _body?: boolean }, res: Response, next: NextFunction): void => {
    if (req.method !== 'POST' || !(exact.has(req.path) || patterns.some((p) => p.test(req.path)))) return next();
    const reject = (): void => {
      if (res.headersSent) return;
      // Se responde y se cierra la conexión (sin cortarla antes de que el cliente lea la respuesta); lo que falte por llegar se descarta
      res.setHeader('Connection', 'close');
      res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'La solicitud es demasiado grande', request_id: req.requestId ?? null, details: [] } });
      req.resume();
    };
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limitBytes) return reject();
    const chunks: Buffer[] = [];
    let size = 0;
    let rejected = false;
    req.on('data', (c: Buffer) => {
      if (rejected) return;
      size += c.length;
      if (size > limitBytes) {
        rejected = true;
        chunks.length = 0;
        reject();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (rejected) return;
      req.body = Buffer.concat(chunks);
      req._body = true; // el lector JSON de Nest (body-parser) respeta esta marca y no vuelve a leer
      next();
    });
    req.on('error', (e) => next(e));
  };
}

/**
 * Lector de cuerpo JSON con un límite propio para UNA ruta (M9.6): el webhook de WhatsApp por QR trae los archivos en base64 dentro del aviso (hasta 25 MB), mientras que el resto de la API conserva el
 * límite estándar. Lo lee a mano (sin depender de `express`/`body-parser`), lo interpreta y lo deja en `req.body` ya como objeto; un JSON roto responde 400 y uno demasiado grande, 413.
 */
export function jsonBodyFor(path: RegExp, limitBytes: number) {
  return (req: Request & { requestId?: string; _body?: boolean }, res: Response, next: NextFunction): void => {
    if (req.method !== 'POST' || !path.test(req.path)) return next();
    const fail = (status: number, code: string, message: string): void => {
      if (res.headersSent) return;
      res.setHeader('Connection', 'close');
      res.status(status).json({ error: { code, message, request_id: req.requestId ?? null, details: [] } });
      req.resume();
    };
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limitBytes) return fail(413, 'PAYLOAD_TOO_LARGE', 'La solicitud es demasiado grande');
    const chunks: Buffer[] = [];
    let size = 0;
    let rejected = false;
    req.on('data', (c: Buffer) => {
      if (rejected) return;
      size += c.length;
      if (size > limitBytes) {
        rejected = true;
        chunks.length = 0;
        fail(413, 'PAYLOAD_TOO_LARGE', 'La solicitud es demasiado grande');
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (rejected) return;
      try {
        req.body = chunks.length === 0 ? {} : (JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
      } catch {
        return fail(400, 'VALIDATION_ERROR', 'El cuerpo no es un JSON válido');
      }
      req._body = true; // el lector JSON de Nest respeta esta marca y no vuelve a leer
      next();
    });
    req.on('error', (e) => next(e));
  };
}
