import { expect } from 'vitest';
import { SocialError, type SocialMessagingProvider } from '../../src/modules/social';

export const KEY = 'sk_clave-de-prueba-del-contrato-0001';
export const REDIRECT = 'https://app.ejemplo.test/v1/integrations/zernio/connect/callback?ss_state=estado.firmado';

/** Lo que cada adaptador aporta al contrato: su proveedor y cómo «autoriza» una persona la pantalla (devuelve el identificador de la cuenta que apareció). */
export interface SocialHarness {
  provider: SocialMessagingProvider;
  authorize: (authUrl: string) => Promise<string>;
}

/**
 * Contract test del puerto `SocialMessagingProvider` (CLAUDE.md: cada adaptador tiene fake y contract test). Lo cumplen el fake y el adaptador de Zernio (contra un servidor simulado).
 */
export async function socialProviderContract(make: () => SocialHarness): Promise<void> {
  const { provider, authorize } = make();
  const externalId = '01890000-0000-7000-8000-000000000001';

  // 1) crear el perfil dos veces con el mismo identificador devuelve el mismo
  const { profileId } = await provider.createProfile(KEY, { externalId, name: `ss-${externalId}` });
  expect(profileId).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  expect((await provider.createProfile(KEY, { externalId, name: `ss-${externalId}` })).profileId).toBe(profileId);

  // 2) un perfil recién creado no tiene cuentas
  expect(await provider.listAccounts(KEY, profileId)).toEqual([]);

  // 3) la dirección de autorización es https y no lleva la clave
  const { url } = await provider.connectUrl(KEY, { platform: 'facebook', profileId, redirectUrl: REDIRECT });
  expect(new URL(url).protocol).toBe('https:');
  expect(url).not.toContain(KEY);

  // 4) tras autorizar, la cuenta aparece SOLO en ese perfil, activa
  const accountId = await authorize(url);
  const accounts = await provider.listAccounts(KEY, profileId);
  expect(accounts).toHaveLength(1);
  expect(accounts[0]).toMatchObject({ accountId, profileId, platform: 'facebook', active: true, needsReconnect: false });
  const other = await provider.createProfile(KEY, { externalId: '01890000-0000-7000-8000-000000000002', name: 'ss-01890000-0000-7000-8000-000000000002' });
  expect(await provider.listAccounts(KEY, other.profileId)).toEqual([]);

  // 5) desconectar la quita; repetirlo no es un error
  await provider.disconnectAccount(KEY, accountId);
  expect(await provider.listAccounts(KEY, profileId)).toEqual([]);
  await expect(provider.disconnectAccount(KEY, accountId)).resolves.toBeUndefined();

  // 6) pedir la conexión de un perfil que no existe es un error del puerto, sin la clave en el mensaje
  const bad = await provider.connectUrl(KEY, { platform: 'instagram', profileId: 'noexiste', redirectUrl: REDIRECT }).catch((e: unknown) => e);
  expect(bad).toBeInstanceOf(SocialError);
  expect((bad as Error).message).not.toContain(KEY);
}
