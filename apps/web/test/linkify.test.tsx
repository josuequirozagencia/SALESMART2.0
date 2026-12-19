import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { linkify } from '../src/features/inbox/linkify';

describe('enlaces en el texto de un mensaje', () => {
  it('convierte las direcciones web en enlaces que abren aparte, sin la puntuación final', () => {
    const { container } = render(<p>{linkify('Mira https://example.com/a?x=1&y=2. Y www.sitio.ec, o (https://es.wikipedia.org/wiki/Guayas_(río))')}</p>);
    expect(screen.getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['https://example.com/a?x=1&y=2', 'https://www.sitio.ec', 'https://es.wikipedia.org/wiki/Guayas_(río)']);
    expect(screen.getAllByRole('link')[0]).toHaveAttribute('rel', 'noopener noreferrer');
    expect(container.textContent).toBe('Mira https://example.com/a?x=1&y=2. Y www.sitio.ec, o (https://es.wikipedia.org/wiki/Guayas_(río))');
  });

  it('no enlaza otros esquemas ni toca el texto sin direcciones', () => {
    render(<p>{linkify('javascript:alert(1) data:text/html,x hola')}</p>);
    expect(screen.queryByRole('link')).toBeNull();
  });
});
