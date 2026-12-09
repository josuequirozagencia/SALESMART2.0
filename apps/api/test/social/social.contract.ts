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

  // 4b) enviar devuelve el identificador del mensaje; repetir con la MISMA llave no envía otro; otra llave, sí
  const input = { accountId, conversationId: 'conv-1:abc', text: 'Hola', attachment: null, replyToId: null, humanAgent: false, idempotencyKey: '01890000-0000-7000-8000-0000000000a1' };
  const sent = await provider.sendMessage(KEY, input);
  expect(sent.textFailed).toBe(false);
  expect(sent.messageIds).toHaveLength(1);
  expect(await provider.sendMessage(KEY, input)).toEqual(sent);
  expect((await provider.sendMessage(KEY, { ...input, idempotencyKey: '01890000-0000-7000-8000-0000000000a2' })).messageIds[0]).not.toBe(sent.messageIds[0]);
  await expect(provider.sendMessage(KEY, { ...input, conversationId: '..' })).rejects.toBeInstanceOf(SocialError);

  // 4c) plantillas (82.4a): listar normaliza; crear la deja en revisión y aparece en la lista; repetirla se rechaza con explicación; una aprobada se envía sola
  const before = await provider.listTemplates(KEY, accountId);
  const approved = before.find((t) => t.name === 'recordatorio_cita')!;
  expect(approved).toMatchObject({ language: 'es', status: 'approved', parameterFormat: 'positional' });
  expect(before.find((t) => t.name === 'seguimiento_nombrado')).toMatchObject({ parameterFormat: 'named' });
  const draft = { name: 'nueva_del_contrato', language: 'es', category: 'utility' as const, header: null, body: { text: 'Hola {{1}}, ya está listo.', examples: ['Ana'] }, footer: null, buttons: [] };
  const created = await provider.createTemplate(KEY, accountId, draft);
  expect(created).toMatchObject({ status: 'pending', category: 'utility' });
  expect((await provider.listTemplates(KEY, accountId)).find((t) => t.name === draft.name)).toMatchObject({ status: 'pending' });
  const again = await provider.createTemplate(KEY, accountId, draft).catch((e: unknown) => e);
  expect(again).toBeInstanceOf(SocialError);
  expect(again).toMatchObject({ code: 'rejected' });
  expect((again as SocialError).detail).toBeTruthy();
  expect((again as Error).message).not.toContain(KEY);
  const template = { name: approved.name, language: 'es', components: [{ type: 'body' as const, subType: null, index: null, parameters: ['Ana', 'viernes', '10:00'].map((text) => ({ name: null, text })) }] };
  const templated = await provider.sendMessage(KEY, { ...input, text: null, template, idempotencyKey: '01890000-0000-7000-8000-0000000000a3' });
  expect(templated.messageIds).toHaveLength(1);

  // 4d) abrir una conversación con plantilla (ADR-85): devuelve la conversación (la misma para el mismo número) y el mensaje; un destinatario que no es un teléfono se rechaza
  const opening = { accountId, participantId: '593987000123', template, idempotencyKey: '01890000-0000-7000-8000-0000000000a4' };
  const opened = await provider.startConversation(KEY, opening);
  expect(opened.conversationId).toMatch(/^[A-Za-z0-9_.:=-]{1,200}$/);
  expect(opened.messageId).toBeTruthy();
  expect((await provider.startConversation(KEY, { ...opening, idempotencyKey: '01890000-0000-7000-8000-0000000000a5' })).conversationId).toBe(opened.conversationId);
  for (const participantId of ['+593987000123', 'abc', '12']) await expect(provider.startConversation(KEY, { ...opening, participantId })).rejects.toBeInstanceOf(SocialError);

  // 5) desconectar la quita; repetirlo no es un error
  await provider.disconnectAccount(KEY, accountId);
  expect(await provider.listAccounts(KEY, profileId)).toEqual([]);
  await expect(provider.disconnectAccount(KEY, accountId)).resolves.toBeUndefined();

  // 6) pedir la conexión de un perfil que no existe es un error del puerto, sin la clave en el mensaje
  const bad = await provider.connectUrl(KEY, { platform: 'instagram', profileId: 'noexiste', redirectUrl: REDIRECT }).catch((e: unknown) => e);
  expect(bad).toBeInstanceOf(SocialError);
  expect((bad as Error).message).not.toContain(KEY);
}
