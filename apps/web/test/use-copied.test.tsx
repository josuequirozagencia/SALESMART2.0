import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCopied } from '../src/ui/useCopied';

describe('useCopied', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('dice «Copiado» y vuelve solo; copiar otra vez reinicia la cuenta', () => {
    const { result } = renderHook(() => useCopied(1500));
    act(() => result.current[1]());
    act(() => { vi.advanceTimersByTime(1000); });
    act(() => result.current[1]());
    act(() => { vi.advanceTimersByTime(1000); });
    expect(result.current[0]).toBe(true);
    act(() => { vi.advanceTimersByTime(500); });
    expect(result.current[0]).toBe(false);
  });

  it('al cerrar la pantalla no deja un temporizador pendiente', () => {
    const { result, unmount } = renderHook(() => useCopied());
    act(() => result.current[1]());
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
