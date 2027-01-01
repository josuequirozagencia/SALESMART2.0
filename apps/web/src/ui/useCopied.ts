import { useCallback, useEffect, useState } from 'react';

/** Estado «Copiado» que vuelve solo a «Copiar» tras `ms`. El temporizador se cancela al desmontar: no toca una pantalla que ya no existe. */
export function useCopied(ms = 1500): [boolean, () => void] {
  const [at, setAt] = useState(0);
  useEffect(() => {
    if (!at) return;
    const timer = setTimeout(() => setAt(0), ms);
    return () => clearTimeout(timer);
  }, [at, ms]);
  return [at > 0, useCallback(() => setAt((n) => n + 1), [])];
}
