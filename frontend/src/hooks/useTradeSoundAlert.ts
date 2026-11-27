/**
 * 基于原生 Web Audio API 的零延迟买卖与巨鲸异动合成音效工具
 * 无需加载外部 MP3 资源，无网络开销：
 * - buy: 清脆升调双音和弦（做多买入信号 / 大额主动买单）
 * - sell: 沉稳降调警示双音（做空卖出信号 / 大额主动卖单）
 * - whale: 声呐泛音脉冲（链上实名巨鲸加减仓异动）
 */
import { useCallback, useRef } from 'react';

export type SoundToneType = 'buy' | 'sell' | 'whale';

export function useTradeSoundAlert() {
  const audioCtxRef = useRef<AudioContext | null>(null);
  const lastPlayMsRef = useRef<number>(0);

  const getContext = useCallback((): AudioContext | null => {
    if (typeof window === 'undefined') return null;
    if (!audioCtxRef.current) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        audioCtxRef.current = new AudioCtx();
      }
    }
    if (audioCtxRef.current && audioCtxRef.current.state === 'suspended') {
      audioCtxRef.current.resume().catch(() => {});
    }
    return audioCtxRef.current;
  }, []);

  const playSound = useCallback(
    (tone: SoundToneType, force = false) => {
      const nowMs = Date.now();
      // 非试听强制触发时，限制最短发声间隔 900ms 防止高频连响刺耳
      if (!force && nowMs - lastPlayMsRef.current < 900) {
        return;
      }
      lastPlayMsRef.current = nowMs;

      const ctx = getContext();
      if (!ctx) return;

      try {
        const now = ctx.currentTime;
        const playNote = (freq: number, startOffset: number, duration: number, type: OscillatorType = 'sine', peakGain = 0.12) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = type;
          osc.frequency.setValueAtTime(freq, now + startOffset);
          gain.gain.setValueAtTime(0.001, now + startOffset);
          gain.gain.exponentialRampToValueAtTime(peakGain, now + startOffset + 0.02);
          gain.gain.exponentialRampToValueAtTime(0.0008, now + startOffset + duration);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now + startOffset);
          osc.stop(now + startOffset + duration + 0.02);
        };

        if (tone === 'buy') {
          playNote(587.33, 0, 0.14, 'triangle', 0.13);    // D5
          playNote(880.0, 0.11, 0.24, 'triangle', 0.14);  // A5 升调明亮音
        } else if (tone === 'sell') {
          playNote(523.25, 0, 0.14, 'sine', 0.13);        // C5
          playNote(349.23, 0.12, 0.26, 'sine', 0.14);     // F4 降调警示音
        } else {
          playNote(440.0, 0, 0.16, 'sine', 0.12);         // A4
          playNote(659.25, 0.14, 0.28, 'sine', 0.13);     // E5 声呐脉冲
        }
      } catch {
        // 忽略浏览器自动播放策略未解锁前的静默失败
      }
    },
    [getContext]
  );

  return { playSound };
}
