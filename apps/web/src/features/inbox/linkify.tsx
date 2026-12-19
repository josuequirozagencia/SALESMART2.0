import type { ReactNode } from 'react';

const URL_PATTERN = /((?:https?:\/\/|www\.)[^\s<>"']+)/gi;
/** La puntuación que cierra una frase no es parte del enlace; un «)» sí lo es cuando tiene su «(» dentro. */
function split(raw: string): [string, string] {
  let end = raw.length;
  while (end > 0 && /[.,;:!?)\]}»]/.test(raw[end - 1]!)) {
    const head = raw.slice(0, end);
    if (head.endsWith(')') && head.split('(').length >= head.split(')').length) break;
    end -= 1;
  }
  return [raw.slice(0, end), raw.slice(end)];
}

/** El texto de un mensaje con sus direcciones web como enlaces. Solo http(s): el texto lo escribe cualquiera, así que nunca se arma otro esquema. */
export function linkify(text: string): ReactNode {
  const parts = text.split(URL_PATTERN);
  if (parts.length === 1) return text;
  return parts.map((part, i) => {
    if (i % 2 === 0) return part;
    const [url, rest] = split(part);
    return (
      <span key={i}>
        <a href={/^www\./i.test(url) ? `https://${url}` : url} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2" onClick={(e) => e.stopPropagation()}>{url}</a>
        {rest}
      </span>
    );
  });
}
