import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RecordingWave } from '../src/features/inbox/RecordingWave';

const analyser = (level: number) => ({ frequencyBinCount: 128, getByteFrequencyData: (d: Uint8Array) => d.fill(level) }) as unknown as AnalyserNode;
const bars = () => Array.from(screen.getByTestId('recording-wave').children) as HTMLElement[];

describe('onda mientras se graba', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('las barras siguen el volumen del micrófono y el dibujo se detiene al salir', () => {
    const cancel = vi.fn();
    vi.stubGlobal('requestAnimationFrame', () => 7);
    vi.stubGlobal('cancelAnimationFrame', cancel);
    const { unmount } = render(<RecordingWave analyser={analyser(204)} />);
    expect(bars()).toHaveLength(40);
    expect(bars().every((b) => b.style.transform === 'scaleY(0.80)')).toBe(true);
    unmount();
    expect(cancel).toHaveBeenCalledWith(7);
  });

  it('quietas sin analizador o con «reducir movimiento»', () => {
    const { rerender } = render(<RecordingWave analyser={null} />);
    expect(bars()[0]!.style.transform).toBe('scaleY(0.12)');
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    rerender(<RecordingWave analyser={analyser(255)} />);
    expect(bars()[0]!.style.transform).toBe('scaleY(0.12)');
  });
});
