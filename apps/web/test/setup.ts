import '@testing-library/jest-dom/vitest';
import { cleanup, configure } from '@testing-library/react';
import { afterEach, vi } from 'vitest';
import { clearDrafts } from '../src/features/inbox/draftStore';

// Con toda la suite en paralelo (y en los runners de CI) 1 s se queda corto para findBy*/waitFor: no es un fallo de la app
// La fila de medición del `TagRow` (ADR-88 fase 2) vive fuera de flujo con `data-tag-measurer="true"`: se excluye de las consultas para que `getByText` no encuentre duplicados.
// El selector descendente excluye también los hijos (Testing Library compara el nodo contra `ignore` con `matches`, no contra sus ancestros).
configure({ asyncUtilTimeout: 4000, defaultIgnore: 'script, style, [data-tag-measurer], [data-tag-measurer] *' });
afterEach(() => {
  cleanup();
  clearDrafts();
  // Las preferencias de distribución (barra lateral, columnas del Inbox) y el tema viven en localStorage: una prueba no debe heredar las de otra
  if (typeof window !== 'undefined') window.localStorage.clear();
});

// La conexión en vivo del Inbox no abre red en las pruebas: `fake-socket` la sustituye y cada prueba decide qué llega
vi.mock('socket.io-client', async () => {
  const m = await import('./fake-socket');
  return { io: m.fakeIo };
});
