// ADR-90: a qué pixel y a qué cuenta de WhatsApp Business va cada evento (reglas puras)
import { describe, expect, it } from 'vitest';
import { effectiveBranch, firstUsableChannel, resolveMessaging } from '../../src/modules/attribution/meta-routing';

const DEFAULT = { id: 'def', isDefault: true, status: 'active' };
const MALL = { id: 'mall', isDefault: false, status: 'active' };
const OFF = { id: 'off', isDefault: false, status: 'inactive' };
const ALL = [DEFAULT, MALL, OFF];

describe('la sucursal que vale', () => {
  it('la asignada si está activa; sin asignar, desactivada o desconocida, la por omisión; sin sucursales, ninguna', () => {
    expect(effectiveBranch('mall', ALL)).toBe(MALL);
    for (const id of [null, undefined, 'off', 'no-existe']) expect(effectiveBranch(id, ALL)).toBe(DEFAULT);
    expect(effectiveBranch('mall', [])).toBeNull();
  });
});

describe('la mensajería de un número', () => {
  it('con cuenta y dataset propios manda a los suyos, con el token de su sucursal', () => {
    expect(resolveMessaging({ branchId: 'mall', wabaId: '111', messagingDatasetId: '222' }, ALL)).toEqual({ via: 'connection', branchId: 'mall', wabaId: '111', messagingDatasetId: '222' });
    expect(resolveMessaging({ branchId: null, wabaId: '111', messagingDatasetId: '222' }, ALL)).toEqual({ via: 'connection', branchId: 'def', wabaId: '111', messagingDatasetId: '222' });
  });
  it('sin conexión, sin cuenta (QR sin escribirla) o sin dataset, vale lo de la empresa', () => {
    for (const c of [null, { branchId: 'mall', wabaId: null, messagingDatasetId: '222' }, { branchId: 'mall', wabaId: '111', messagingDatasetId: null }]) expect(resolveMessaging(c, ALL)).toEqual({ via: 'company' });
  });
});

describe('por qué conexión sale', () => {
  it('la del clic; si se borró o no se sabe, la del último clic del contacto y luego la de su última conversación', () => {
    const ok = (channelId: string | null) => ({ channelId, usable: true });
    const gone = (channelId: string) => ({ channelId, usable: false });
    expect(firstUsableChannel([ok('a'), ok('b'), ok('c')])).toBe('a');
    expect(firstUsableChannel([gone('a'), ok('b'), ok('c')])).toBe('b');
    expect(firstUsableChannel([ok(null), gone('b'), ok('c')])).toBe('c');
    expect(firstUsableChannel([ok(null), gone('b')])).toBeNull();
  });
});
