import { useEffect, useRef } from 'react';

const BARS = 40;
const QUIET = 0.12;

/**
 * El sonido del micrófono mientras se graba, como barras que se mueven con la voz (las frecuencias graves, donde está la voz, al centro). Es decorativo: con «reducir movimiento»
 * o sin Web Audio quedan quietas y la grabación funciona igual.
 */
export function RecordingWave({ analyser }: { analyser: AnalyserNode | null }) {
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const bars = box.current?.children;
    if (!analyser || !bars || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const data = new Uint8Array(analyser.frequencyBinCount);
    let frame = 0;
    const draw = (): void => {
      analyser.getByteFrequencyData(data);
      for (let i = 0; i < bars.length; i += 1) {
        const bin = 1 + Math.floor(Math.abs(i - (bars.length - 1) / 2));
        (bars[i] as HTMLElement).style.transform = `scaleY(${Math.max(QUIET, (data[bin] ?? 0) / 255).toFixed(2)})`;
      }
      frame = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(frame);
  }, [analyser]);
  return (
    <span ref={box} aria-hidden="true" data-testid="recording-wave" className="flex h-7 min-w-0 flex-1 items-center justify-center gap-[2px] overflow-hidden">
      {Array.from({ length: BARS }, (_, i) => <span key={i} className="h-full w-[3px] shrink-0 rounded-full bg-current" style={{ transform: `scaleY(${QUIET})` }} />)}
    </span>
  );
}
