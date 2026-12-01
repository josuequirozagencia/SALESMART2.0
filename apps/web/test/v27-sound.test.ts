// V27 — volumen, limitador y «un solo sonido por suceso». Audio simulado: se mira qué volumen se pide y si se intercala el limitador.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { effectiveGain, FILE_PEAK, playIncomingSound, soundVolume, TONE_PEAK, unlockSound, volumeKey } from '../src/lib/notifySound';
import { getBrand, parseBrand, resetBrand, setBrand } from '../src/lib/platformBrand';
import { BURST_MS, claimSound, markSilent, resetSoundLedger, ringOnce, SEEN_MS } from '../src/lib/soundDedupe';

const spy = vi.hoisted(() => ({ peaks: [] as number[], limiters: 0, tones: 0 }));
class FakeAudioContext {
  state = 'running';
  currentTime = 0;
  destination = {};
  resume(): Promise<void> {
    return Promise.resolve();
  }
  createGain() {
    return { gain: { value: 1, setValueAtTime() {}, exponentialRampToValueAtTime: (v: number) => { if (v > 0.001) spy.peaks.push(v); } }, connect() {} };
  }
  createOscillator() {
    spy.tones += 1;
    return { type: '', frequency: { value: 0 }, connect() {}, start() {}, stop() {} };
  }
  createDynamicsCompressor() {
    spy.limiters += 1;
    const p = () => ({ value: 0 });
    return { threshold: p(), knee: p(), ratio: p(), attack: p(), release: p(), connect() {} };
  }
}

beforeEach(() => {
  vi.stubGlobal('AudioContext', FakeAudioContext);
  spy.peaks.length = 0;
  spy.limiters = 0;
  spy.tones = 0;
  resetBrand();
  resetSoundLedger();
  unlockSound();
});

describe('volumen', () => {
  it('efectivo = base de la plataforma × volumen personal', () => {
    expect(effectiveGain(100, 100)).toBe(1);
    expect(effectiveGain(50, 200)).toBe(1);
    expect(effectiveGain(100, 200)).toBe(2);
    expect(effectiveGain(0, 200)).toBe(0);
    expect(effectiveGain(250, 100)).toBe(1); // fuera de rango se recorta
  });

  it('el tono sube a 0,35; con volumen alto se intercala el limitador y con el normal no', () => {
    expect(TONE_PEAK).toBe(0.35);
    expect(FILE_PEAK).toBe(0.9);
    expect(playIncomingSound(100)).toBe(true);
    expect(spy.peaks).toEqual([0.35]);
    expect(spy.limiters).toBe(0);
    setBrand({ ...getBrand(), soundGain: 200 });
    playIncomingSound(100);
    expect(spy.peaks.at(-1)).toBeCloseTo(0.7);
    expect(spy.limiters).toBe(1);
    playIncomingSound(50); // 200 % × 50 % = 100 %
    expect(spy.limiters).toBe(1);
  });

  it('en cero no toca nada; el volumen guardado vale entre 0 y 100 y por omisión es 100', () => {
    expect(playIncomingSound(0)).toBe(true);
    expect(spy.tones).toBe(0);
    expect(soundVolume('u', 'o')).toBe(100);
    window.localStorage.setItem(volumeKey('u', 'o'), '35');
    expect(soundVolume('u', 'o')).toBe(35);
    window.localStorage.setItem(volumeKey('u', 'o'), 'raro');
    expect(soundVolume('u', 'o')).toBe(100);
  });

  it('el volumen base llega con la marca; fuera de rango se ignora', () => {
    expect(parseBrand({ sound_gain: 150 }).soundGain).toBe(150);
    for (const bad of [49, 201, '150', undefined]) expect(parseBrand({ sound_gain: bad }).soundGain).toBe(100);
  });
});

describe('un solo sonido por suceso', () => {
  it('el mismo identificador no vuelve a sonar en 60 s, aunque llegue por otra vía; pasado ese tiempo sí', async () => {
    expect(await claimSound('m1', 1_000)).toBe(true);
    expect(await claimSound('m1', 8_000)).toBe(false); // el push, segundos después
    expect(await claimSound('m1', 1_000 + SEEN_MS + 1)).toBe(true);
  });

  it('dos sucesos casi a la vez (mensaje con mención) suenan una vez', async () => {
    expect(await claimSound('m1', 10_000)).toBe(true);
    expect(await claimSound('n1', 10_200)).toBe(false);
    expect(await claimSound('n1', 10_200 + BURST_MS)).toBe(false); // ya quedó atendido
    expect(await claimSound('m2', 10_000 + BURST_MS + 1)).toBe(true);
  });

  it('lo atendido en silencio no suena después y no tapa al siguiente', async () => {
    await markSilent('m1', 1_000);
    expect(await claimSound('m1', 1_100)).toBe(false);
    expect(await claimSound('m2', 1_100)).toBe(true);
  });

  it('la memoria es del navegador: otra pestaña ve lo que ya sonó', async () => {
    await claimSound('m1', 5_000);
    expect(window.localStorage.getItem('ss.soundseen.v1')).toContain('m1');
    window.localStorage.setItem('ss.soundseen.v1', JSON.stringify({ ids: { m9: 5_000 }, last: 5_000 })); // lo escribió otra pestaña
    expect(await claimSound('m9', 20_000)).toBe(false);
  });

  it('ringOnce toca una sola vez', async () => {
    await ringOnce('m1', 100);
    await ringOnce('m1', 100);
    expect(spy.tones).toBe(2); // un tono son dos osciladores
  });
});
