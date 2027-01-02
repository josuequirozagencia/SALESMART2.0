import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Controller, Get, Header, Res, StreamableFile } from '@nestjs/common';
import { FORM_EMBED_SCRIPT } from '@sales-smart/shared';
import type { Response } from 'express';
import { Public } from '../../http';
import { formPreviewCsp, formPreviewHtml } from './form-page';

/** Solo las banderas de Twemoji (gráficos CC-BY 4.0 de Twitter y colaboradores), 78 KB: Windows no las trae. */
const FLAGS = readFileSync(createRequire(__filename).resolve('country-flag-emoji-polyfill/dist/TwemojiCountryFlags.woff2'));

/**
 * El código del formulario embebible (M9.2, ADR-09/54): `GET /v1/embed/v1.js`. PÚBLICO y estático (el mismo para todas las empresas: nada de datos). La versión va en la dirección: un cambio
 * que rompa la compatibilidad sería `v2.js`, y las páginas que ya incrustan `v1.js` siguen funcionando. Se puede guardar unos minutos en el navegador y en intermediarios; `nosniff` y
 * `cross-origin` para que cualquier página pueda cargarlo con una etiqueta `<script>`.
 */
@Public()
@Controller('embed')
export class FormsEmbedController {
  @Get('v1.js')
  @Header('Content-Type', 'application/javascript; charset=utf-8')
  @Header('Cache-Control', 'public, max-age=300')
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Cross-Origin-Resource-Policy', 'cross-origin')
  script(): string {
    return FORM_EMBED_SCRIPT;
  }

  /** La fuente con las banderas del selector de país (ADR-109). Pública y fija; la usan páginas de otros dominios, y el navegador exige CORS para las fuentes. */
  @Get('flags.woff2')
  @Header('Cache-Control', 'public, max-age=2592000')
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Cross-Origin-Resource-Policy', 'cross-origin')
  @Header('Access-Control-Allow-Origin', '*')
  flags(): StreamableFile {
    return new StreamableFile(FLAGS, { type: 'font/woff2' });
  }

  /** La página donde el editor dibuja la vista previa en vivo (ADR-98). Pública y fija: no lee ni recibe datos de ninguna empresa; el borrador llega del editor por `postMessage`, dentro del navegador. */
  @Get('preview')
  @Header('Cache-Control', 'public, max-age=300')
  @Header('X-Content-Type-Options', 'nosniff')
  preview(@Res({ passthrough: true }) res: Response): string {
    res.setHeader('Content-Security-Policy', formPreviewCsp());
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return formPreviewHtml();
  }
}
