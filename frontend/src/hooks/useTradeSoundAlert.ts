/**
 * 基于原生 Web Audio API 的高辨识度多交易类型合成音效引擎
 * 内置动态压缩放大器 (DynamicsCompressor)，确保在笔记本外放与嘈杂环境下清晰响亮且不破音：
 * - futures_buy:  合约大单主买 —— 急促清脆三连升调电子琶音 (C5 -> E5 -> C6)
 * - futures_sell: 合约大单砸卖 —— 高穿透俯冲双锯齿警示音 (A5 -> D5 -> G4)
 * - spot_buy:     现货大额买入 —— 清脆双频金属金币铃声 (D6 + A6 亮泛音)
 * - spot_sell:    现货大额卖出 —— 双击木槌顿挫降调音 (G5 -> C5)
 * - liquidation:  合约强平爆仓 —— 急促三脉冲高频雷达警报 (1245Hz <-> 932Hz)
 * - whale:        实名巨鲸异动 —— 深海声呐共振脉冲 + 空间泛音回波
 * - signal_long:  做多共振信号 —— 四音上行大三和弦号角提示音
 * - signal_short: 做空共振信号 —— 四音下行小调庄重警示号角音
 */
import { useCallback, useRef } from 'react';

export type SoundToneType =
  | 'futures_buy'
  | 'futures_sell'
  | 'spot_buy'
  | 'spot_sell'
  | 'liquidation'
  | 'whale'
  | 'signal_long'
  | 'signal_short';

interface AudioNodesBundle {
  ctx: AudioContext;
  compressor: DynamicsCompressorNode;
  masterGain: GainNode;
}

export function useTradeSoundAlert() {
  const bundleRef = useRef<AudioNodesBundle | null>(null);
  const lastPlayByGroupRef = useRef<Record<string, number>>({});

  const getAudioBundle = useCallback((): AudioNodesBundle | null => {
    if (typeof window === 'undefined') return null;
    if (!bundleRef.current) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return null;

      const ctx = new AudioCtx();
      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.setValueAtTime(-18, ctx.currentTime);
      compressor.knee.setValueAtTime(12, ctx.currentTime);
      compressor.ratio.setValueAtTime(4, ctx.currentTime);
      compressor.attack.setValueAtTime(0.003, ctx.currentTime);
      compressor.release.setValueAtTime(0.15, ctx.currentTime);

      const masterGain = ctx.createGain();
      masterGain.gain.setValueAtTime(0.85, ctx.currentTime);

      compressor.connect(masterGain);
      masterGain.connect(ctx.destination);
      bundleRef.current = { ctx, compressor, masterGain };
    }

    const { ctx } = bundleRef.current;
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    return bundleRef.current;
  }, []);

  const playSound = useCallback(
    (tone: SoundToneType, volume = 0.85, force = false) => {
      const nowMs = Date.now();
      const group = tone.startsWith('signal')
        ? 'signal'
        : tone === 'whale'
          ? 'whale'
          : tone === 'liquidation'
            ? 'liq'
            : 'trade';
      const minGapMs = group === 'trade' ? 650 : 350;
      const prevMs = lastPlayByGroupRef.current[group] ?? 0;

      if (!force && nowMs - prevMs < minGapMs) {
        return;
      }
      lastPlayByGroupRef.current[group] = nowMs;

      const bundle = getAudioBundle();
      if (!bundle) return;

      try {
        const { ctx, compressor, masterGain } = bundle;
        const safeVol = Math.max(0.05, Math.min(1.0, volume));
        masterGain.gain.setValueAtTime(safeVol, ctx.currentTime);

        const t0 = ctx.currentTime;

        const playRichNote = (opts: {
          freq: number;
          endFreq?: number;
          startOffset: number;
          duration: number;
          type: OscillatorType;
          subType?: OscillatorType;
          subDetuneCents?: number;
          peakGain: number;
          lowpassHz?: number;
        }) => {
          const start = t0 + opts.startOffset;
          const stop = start + opts.duration;

          const gainNode = ctx.createGain();
          gainNode.gain.setValueAtTime(0.001, start);
          gainNode.gain.linearRampToValueAtTime(opts.peakGain, start + 0.012);
          gainNode.gain.exponentialRampToValueAtTime(0.0008, stop);

          let targetNode: AudioNode = gainNode;
          if (opts.lowpassHz) {
            const filter = ctx.createBiquadFilter();
            filter.type = 'lowpass';
            filter.frequency.setValueAtTime(opts.lowpassHz, start);
            filter.connect(gainNode);
            targetNode = filter;
          }
          gainNode.connect(compressor);

          const osc1 = ctx.createOscillator();
          osc1.type = opts.type;
          osc1.frequency.setValueAtTime(opts.freq, start);
          if (opts.endFreq) {
            osc1.frequency.exponentialRampToValueAtTime(opts.endFreq, stop);
          }
          osc1.connect(targetNode);
          osc1.start(start);
          osc1.stop(stop + 0.015);

          if (opts.subType) {
            const osc2 = ctx.createOscillator();
            osc2.type = opts.subType;
            osc2.frequency.setValueAtTime(opts.freq, start);
            if (opts.endFreq) {
              osc2.frequency.exponentialRampToValueAtTime(opts.endFreq, stop);
            }
            if (opts.subDetuneCents) {
              osc2.detune.setValueAtTime(opts.subDetuneCents, start);
            }
            const subGain = ctx.createGain();
            subGain.gain.setValueAtTime(0.45, start);
            osc2.connect(subGain);
            subGain.connect(targetNode);
            osc2.start(start);
            osc2.stop(stop + 0.015);
          }
        };

        switch (tone) {
          case 'futures_buy': {
            // 合约主动扫买：明亮急促三连升调琶音 C5 -> E5 -> C6
            playRichNote({ freq: 523.25, startOffset: 0, duration: 0.09, type: 'triangle', subType: 'sawtooth', peakGain: 0.36, lowpassHz: 3200 });
            playRichNote({ freq: 659.25, startOffset: 0.075, duration: 0.09, type: 'triangle', subType: 'sawtooth', peakGain: 0.4, lowpassHz: 3600 });
            playRichNote({ freq: 1046.5, startOffset: 0.15, duration: 0.22, type: 'triangle', subType: 'sawtooth', subDetuneCents: 6, peakGain: 0.46, lowpassHz: 4200 });
            break;
          }
          case 'futures_sell': {
            // 合约主动砸卖：高穿透力三连俯冲警示音 A5 -> D5 -> G4
            playRichNote({ freq: 880.0, startOffset: 0, duration: 0.09, type: 'sawtooth', subType: 'triangle', peakGain: 0.36, lowpassHz: 2400 });
            playRichNote({ freq: 587.33, startOffset: 0.08, duration: 0.1, type: 'sawtooth', subType: 'triangle', peakGain: 0.4, lowpassHz: 2000 });
            playRichNote({ freq: 392.0, endFreq: 330.0, startOffset: 0.165, duration: 0.24, type: 'sawtooth', subType: 'square', peakGain: 0.44, lowpassHz: 1600 });
            break;
          }
          case 'spot_buy': {
            // 现货真金白银买入：清脆双频金币叮当铃声 (D6 + A6)
            playRichNote({ freq: 1174.66, startOffset: 0, duration: 0.16, type: 'sine', subType: 'triangle', peakGain: 0.42 });
            playRichNote({ freq: 1760.0, startOffset: 0.09, duration: 0.32, type: 'sine', subType: 'triangle', subDetuneCents: 8, peakGain: 0.46 });
            break;
          }
          case 'spot_sell': {
            // 现货大额派发卖出：顿挫双木槌敲击降调 (G5 -> C5)
            playRichNote({ freq: 783.99, startOffset: 0, duration: 0.11, type: 'triangle', subType: 'square', peakGain: 0.38, lowpassHz: 1800 });
            playRichNote({ freq: 523.25, startOffset: 0.11, duration: 0.22, type: 'triangle', subType: 'square', peakGain: 0.42, lowpassHz: 1500 });
            break;
          }
          case 'liquidation': {
            // 强平爆仓：急促三脉冲双频交替雷达警报
            playRichNote({ freq: 1244.51, startOffset: 0, duration: 0.075, type: 'square', peakGain: 0.34, lowpassHz: 2800 });
            playRichNote({ freq: 932.33, startOffset: 0.08, duration: 0.075, type: 'square', peakGain: 0.34, lowpassHz: 2800 });
            playRichNote({ freq: 1396.91, startOffset: 0.16, duration: 0.16, type: 'square', subType: 'sawtooth', peakGain: 0.4, lowpassHz: 3000 });
            break;
          }
          case 'whale': {
            // 实名巨鲸异动：深海厚重声呐脉冲 + 空间回响泛音
            playRichNote({ freq: 587.33, startOffset: 0, duration: 0.24, type: 'sine', subType: 'triangle', peakGain: 0.48 });
            playRichNote({ freq: 293.66, startOffset: 0, duration: 0.26, type: 'triangle', peakGain: 0.36 });
            playRichNote({ freq: 880.0, startOffset: 0.2, duration: 0.38, type: 'sine', subDetuneCents: 5, peakGain: 0.32 });
            break;
          }
          case 'signal_long': {
            // 做多共振信号：辉煌四音大三和弦号角 (C5 - E5 - G5 - C6)
            playRichNote({ freq: 523.25, startOffset: 0, duration: 0.12, type: 'triangle', subType: 'sawtooth', peakGain: 0.38, lowpassHz: 3200 });
            playRichNote({ freq: 659.25, startOffset: 0.1, duration: 0.12, type: 'triangle', subType: 'sawtooth', peakGain: 0.4, lowpassHz: 3500 });
            playRichNote({ freq: 783.99, startOffset: 0.2, duration: 0.14, type: 'triangle', subType: 'sawtooth', peakGain: 0.42, lowpassHz: 3800 });
            playRichNote({ freq: 1046.5, startOffset: 0.31, duration: 0.36, type: 'triangle', subType: 'sawtooth', subDetuneCents: 6, peakGain: 0.48, lowpassHz: 4200 });
            break;
          }
          case 'signal_short': {
            // 做空共振信号：庄重四音小调下行警示号角 (B5 - G5 - E5 - B4)
            playRichNote({ freq: 987.77, startOffset: 0, duration: 0.12, type: 'sawtooth', subType: 'triangle', peakGain: 0.38, lowpassHz: 2800 });
            playRichNote({ freq: 783.99, startOffset: 0.1, duration: 0.12, type: 'sawtooth', subType: 'triangle', peakGain: 0.4, lowpassHz: 2600 });
            playRichNote({ freq: 659.25, startOffset: 0.2, duration: 0.14, type: 'sawtooth', subType: 'triangle', peakGain: 0.42, lowpassHz: 2400 });
            playRichNote({ freq: 493.88, startOffset: 0.31, duration: 0.36, type: 'sawtooth', subType: 'triangle', subDetuneCents: -6, peakGain: 0.48, lowpassHz: 2000 });
            break;
          }
        }
      } catch {
        // 忽略浏览器自动播放策略未解锁前的静默异常
      }
    },
    [getAudioBundle]
  );

  return { playSound };
}
