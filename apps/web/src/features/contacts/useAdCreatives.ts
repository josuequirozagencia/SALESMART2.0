import { useMemo } from 'react';
import { useQueries } from '@tanstack/react-query';
import { api } from '../../lib/api';

/** Lo que la plataforma sabe de un anuncio de Meta (v20, ADR-55): titular, texto, dirección, red y la dirección firmada de la miniatura (dura 15 min). */
export interface AdCreative {
  source_id: string;
  headline: string | null;
  body: string | null;
  source_url: string | null;
  platform: 'facebook' | 'instagram' | null;
  /** Nombres reales de Meta (solo si la empresa conectó Meta y el token puede leer anuncios). */
  ad_name?: string | null;
  adset_name?: string | null;
  campaign_name?: string | null;
  /** `no_access`: el token de Meta no puede leer anuncios (falta el permiso ads_read). */
  names_status?: 'ok' | 'not_found' | 'no_access' | 'error' | null;
  thumbnail_url: string | null;
}

/** Lo que acepta `GET /v1/ads/creatives` por petición. */
export const AD_CREATIVES_BATCH = 50;
/** Tope de anuncios que una pantalla pide (10 peticiones): la tabla de Escalamiento puede traer cientos de filas y las primeras son las que más importan. */
export const AD_CREATIVES_MAX = 500;

const EMPTY: Record<string, AdCreative> = {};

/**
 * Los anuncios (por id) que una pantalla muestra, sin repetidos y en el MISMO orden en que llegan (las primeras filas de un reporte son las que más importan), pedidos en tandas de
 * 50 —lo que acepta el servidor— hasta 500. Antes se ordenaban como texto y se cortaba en 50: en «Escalamiento» con más de 50 anuncios, los que caían después quedaban sin miniatura ni
 * nombres. Sin ids no pide nada. Se vuelve a pedir pasados 10 minutos, antes de que caduquen las direcciones firmadas de las miniaturas. Si una tanda falla, la pantalla sigue con lo
 * que ya tiene (sin imagen) y las demás tandas no se ven afectadas.
 */
export function useAdCreatives(ids: ReadonlyArray<string | null | undefined>) {
  const key = [...new Set(ids.filter((x): x is string => typeof x === 'string' && x !== ''))].slice(0, AD_CREATIVES_MAX).join(',');
  const batches = useMemo(() => {
    const clean = key === '' ? [] : key.split(',');
    const out: string[][] = [];
    for (let i = 0; i < clean.length; i += AD_CREATIVES_BATCH) out.push(clean.slice(i, i + AD_CREATIVES_BATCH).sort());
    return out;
  }, [key]);
  const results = useQueries({
    queries: batches.map((batch) => ({
      queryKey: ['ad-creatives', batch],
      retry: false,
      staleTime: 10 * 60_000,
      queryFn: () => api<{ items: Record<string, AdCreative> }>(`/ads/creatives?ids=${encodeURIComponent(batch.join(','))}`),
    })),
  });
  const items = useMemo(() => {
    const merged: Record<string, AdCreative> = {};
    for (const r of results) Object.assign(merged, r.data?.items ?? EMPTY);
    return merged;
  }, [results]);
  const any = results.some((r) => r.data !== undefined);
  return { data: any ? { items } : undefined, isLoading: results.some((r) => r.isLoading) };
}
