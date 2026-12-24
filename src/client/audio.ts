import type { SeasonType, WeatherType } from '../sim/types.js';

export type SoundCue = 'click' | 'chat' | 'gift' | 'news' | 'celebrate';

interface Chord {
  /** Semitones relative to C4 (before season transposition). */
  root: number;
  tones: number[];
}

const CHORDS: Record<string, Chord> = {
  C: { root: 0, tones: [0, 4, 7, 11] }, // Cmaj7
  Am: { root: -3, tones: [-3, 0, 4, 7] }, // Am7
  F: { root: -7, tones: [-7, -3, 0, 4] }, // Fmaj7
  G: { root: -5, tones: [-5, -1, 2, 4] }, // G6
  Em: { root: -8, tones: [-8, -5, -1, 2] }, // Em7
  Dm: { root: -10, tones: [-10, -7, -3, 0] }, // Dm7
};

const PROGRESSIONS: string[][] = [
  ['C', 'Am', 'F', 'G', 'C', 'Em', 'F', 'G'],
  ['F', 'G', 'Em', 'Am', 'F', 'G', 'C', 'C'],
  ['C', 'G', 'Am', 'Em', 'F', 'C', 'Dm', 'G'],
];

/** Major pentatonic pool (C5 .. D6) that sits nicely over every chord above. */
const MELODY_POOL = [12, 14, 16, 19, 21, 24, 26];

/** Rhythm cells for the lead voice: [startBeat, durationBeats]. */
const MELODY_CELLS: Array<Array<[number, number]>> = [
  [[0, 1.5], [1.5, 0.5], [2, 2]],
  [[0.5, 1], [1.5, 1], [3, 1]],
  [[0, 2], [2, 1], [3, 1]],
  [[1, 0.5], [1.5, 0.5], [2, 1.5]],
  [[0, 1], [1, 1], [2, 2]],
];

/**
 * One steady arrangement for every season, time of day and weather. Previously the BGM
 * changed tempo/key/flute density on nightfall, dawn, season rollover and rain; because
 * those changes were applied at the next scheduled bar they were heard as sudden jarring
 * "变奏". Day/night/season now only drive the nature ambience; the music keeps its key,
 * tempo and voice, with variation coming from the melody and 8-bar progression choices.
 */
const BGM_STYLE = { transpose: 0, bpm: 72, density: 0.76 };

const MUTE_STORAGE_KEY = 'agentsTown.audioMuted';

/**
 * Pure procedural Web Audio engine: soft pastoral background music (a relaxed
 * "farming-sim" style fingerpicked guitar + warm pad + airy flute lead over a
 * generated reverb) plus subtle UI chimes and rain ambience.
 * Zero audio assets, zero VRAM. Sound is ON by default; browsers only allow audio
 * after the first click/keypress, so the engine auto-unlocks on the first gesture.
 */
export class TownAudioEngine {
  private ctx: AudioContext | null = null;
  private muted = false;
  private weather: WeatherType = 'sunny';
  private season: SeasonType = 'spring';
  private night = false;
  private amb: {
    white: AudioBuffer;
    brown: AudioBuffer;
    rainRumble: GainNode;
    rainBody: GainNode;
    rainPatter: GainNode;
    rainHiss: GainNode;
    rainSwell: GainNode;
    wind: GainNode;
    leaf: GainNode;
    snow: GainNode;
    windBp: BiquadFilterNode;
  } | null = null;
  private ambTimer: number | null = null;
  private nextEventAt = new Map<string, number>();

  // Background music graph & scheduler
  private bgmVolume = 0.7;
  private bgmMaster: GainNode | null = null;
  private bgmBus: GainNode | null = null;
  private bgmTimer: number | null = null;
  private nextBarTime = 0;
  private barCounter = 0;
  private progression: string[] = PROGRESSIONS[0];
  private melodyIdx = 2;

  constructor() {
    try {
      if (typeof localStorage !== 'undefined' && localStorage.getItem(MUTE_STORAGE_KEY) === '1') {
        this.muted = true;
      }
    } catch {
      // Ignore storage access errors
    }
    this.armAutoUnlock();
    if (!this.muted) {
      this.startBgm();
      this.syncAmbience();
    }
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public isBgmPlaying(): boolean {
    return this.bgmTimer !== null;
  }

  public toggleMute(): boolean {
    return this.setMuted(!this.muted);
  }

  public setMuted(muted: boolean, persist = true): boolean {
    this.muted = muted;
    try {
      if (persist && typeof localStorage !== 'undefined') {
        localStorage.setItem(MUTE_STORAGE_KEY, muted ? '1' : '0');
      }
    } catch {
      // Ignore storage access errors
    }
    if (!this.muted) {
      this.ensureContext();
      this.startBgm();
      this.playCue('click');
    } else {
      this.stopBgm();
    }
    this.syncAmbience();
    return this.muted;
  }

  public setBgmVolume(volume: number): void {
    this.bgmVolume = Math.max(0, Math.min(1, volume));
    this.applyBgmGain();
  }

  public setWeather(weather: WeatherType): void {
    if (this.weather === weather) return;
    this.weather = weather;
    this.applyBgmGain();
    this.syncAmbience();
  }

  public setAmbience(season: SeasonType, night: boolean): void {
    if (this.season === season && this.night === night) return;
    this.season = season;
    this.night = night;
    this.syncAmbience();
  }

  /* ----------------------------- UI chimes ----------------------------- */

  public playCue(cue: SoundCue): void {
    if (this.muted) return;
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const patterns: Record<SoundCue, Array<{ freq: number; delay: number; dur: number; vol: number }>> = {
      click: [{ freq: 523.25, delay: 0, dur: 0.08, vol: 0.05 }],
      chat: [
        { freq: 440, delay: 0, dur: 0.12, vol: 0.045 },
        { freq: 587.33, delay: 0.08, dur: 0.14, vol: 0.045 },
      ],
      gift: [
        { freq: 523.25, delay: 0, dur: 0.14, vol: 0.055 },
        { freq: 659.25, delay: 0.09, dur: 0.16, vol: 0.055 },
        { freq: 783.99, delay: 0.18, dur: 0.22, vol: 0.055 },
      ],
      news: [
        { freq: 392, delay: 0, dur: 0.12, vol: 0.05 },
        { freq: 523.25, delay: 0.1, dur: 0.18, vol: 0.05 },
      ],
      celebrate: [
        { freq: 523.25, delay: 0, dur: 0.14, vol: 0.06 },
        { freq: 659.25, delay: 0.09, dur: 0.14, vol: 0.06 },
        { freq: 783.99, delay: 0.18, dur: 0.16, vol: 0.06 },
        { freq: 1046.5, delay: 0.27, dur: 0.32, vol: 0.065 },
      ],
    };

    for (const note of patterns[cue]) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(note.freq, now + note.delay);
      gain.gain.setValueAtTime(0.0001, now + note.delay);
      gain.gain.exponentialRampToValueAtTime(note.vol, now + note.delay + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + note.delay + note.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + note.delay);
      osc.stop(now + note.delay + note.dur + 0.02);
    }
  }

  /* --------------------------- Background music --------------------------- */

  public startBgm(): void {
    if (this.muted || this.bgmTimer !== null) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    this.buildBgmGraph(ctx);
    this.nextBarTime = ctx.currentTime + 0.2;
    this.barCounter = 0;
    this.progression = PROGRESSIONS[Math.floor(Math.random() * PROGRESSIONS.length)];
    this.bgmTimer = window.setInterval(() => this.pumpScheduler(), 300);
    // applyBgmGain() requires bgmTimer !== null (it is also the "is playing?"
    // guard). Set the timer first or the initial fade-in is silently skipped
    // and BGM stays at 0.0001 until some later setWeather() call applies it.
    this.applyBgmGain(true);
    this.pumpScheduler();
  }

  public stopBgm(): void {
    if (this.bgmTimer !== null) {
      window.clearInterval(this.bgmTimer);
      this.bgmTimer = null;
    }
    if (this.bgmMaster && this.ctx) {
      try {
        this.bgmMaster.gain.setTargetAtTime(0.0001, this.ctx.currentTime, 0.35);
      } catch {
        // Ignore transition errors
      }
    }
  }

  private buildBgmGraph(ctx: AudioContext): void {
    if (this.bgmMaster && this.bgmBus) return;
    const master = ctx.createGain();
    master.gain.value = 0.0001;

    const soften = ctx.createBiquadFilter();
    soften.type = 'lowpass';
    soften.frequency.value = 5200;
    soften.Q.value = 0.4;

    const bus = ctx.createGain();
    const dry = ctx.createGain();
    dry.gain.value = 0.82;
    const wet = ctx.createGain();
    wet.gain.value = 0.55;
    const reverb = ctx.createConvolver();
    reverb.buffer = this.makeImpulse(ctx, 2.9, 2.4);

    bus.connect(dry);
    dry.connect(soften);
    bus.connect(reverb);
    reverb.connect(wet);
    wet.connect(soften);
    soften.connect(master);
    master.connect(ctx.destination);

    this.bgmMaster = master;
    this.bgmBus = bus;
  }

  private makeImpulse(ctx: AudioContext, seconds: number, decay: number): AudioBuffer {
    const length = Math.floor(ctx.sampleRate * seconds);
    const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const data = buffer.getChannelData(ch);
      for (let i = 0; i < length; i++) {
        data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / length, decay);
      }
    }
    return buffer;
  }

  private applyBgmGain(immediate = false): void {
    if (!this.bgmMaster || !this.ctx || this.muted || this.bgmTimer === null) return;
    const rainFactor = this.weather === 'rainy' ? 0.8 : 1;
    const target = Math.max(0.0001, 0.9 * this.bgmVolume * rainFactor);
    try {
      this.bgmMaster.gain.setTargetAtTime(target, this.ctx.currentTime, immediate ? 1.2 : 0.8);
    } catch {
      // Ignore transition errors
    }
  }

  private pumpScheduler(): void {
    const ctx = this.ctx;
    if (!ctx || this.muted) return;
    const style = BGM_STYLE;
    // Look ahead ~2.6s so throttled background tabs keep playing seamlessly
    let guard = 0;
    while (this.nextBarTime < ctx.currentTime + 2.6 && guard < 6) {
      const bpm = style.bpm;
      const beat = 60 / bpm;
      this.scheduleBar(this.nextBarTime, beat);
      this.nextBarTime += beat * 4;
      this.barCounter += 1;
      guard += 1;
    }
  }

  private scheduleBar(t0: number, beat: number): void {
    const style = BGM_STYLE;
    const barInPhrase = this.barCounter % 8;
    if (barInPhrase === 0 && this.barCounter > 0) {
      this.progression = PROGRESSIONS[Math.floor(Math.random() * PROGRESSIONS.length)];
    }
    const chord = CHORDS[this.progression[barInPhrase]];
    const tr = style.transpose;
    const f = (semi: number): number => 261.6256 * Math.pow(2, (semi + tr) / 12);
    const jitter = (): number => (Math.random() - 0.5) * 0.016;

    // 1. Warm pad swell
    for (const tone of chord.tones) {
      this.padNote(f(tone), t0, beat * 4.2, 0.012);
    }

    // 2. Fingerpicked acoustic-guitar style arpeggio (8 eighth-notes)
    const sorted = [...chord.tones].sort((a, b) => a - b);
    const step = beat / 2;
    const arp = [
      chord.root - 12,
      sorted[1],
      sorted[2],
      sorted[3],
      sorted[2],
      sorted[1],
      sorted[3],
      sorted[2],
    ];
    for (let i = 0; i < 8; i++) {
      const isBass = i === 0 || i === 4;
      if (!isBass && Math.random() < 0.1) continue;
      const semi = i === 4 ? chord.root - 12 + 7 : arp[i];
      const vel = (isBass ? 0.075 : 0.042) * (0.86 + Math.random() * 0.28);
      this.pluckNote(f(semi), t0 + i * step + jitter(), vel, isBass ? 2.2 : 1.5);
    }

    // 3. Airy flute lead — steady density all day/season/weather (no abrupt drop-outs)
    const density = style.density;
    const lastBar = barInPhrase === 7;
    if (lastBar) {
      if (Math.random() < density + 0.15) {
        const resolve = [12, 16, 19][Math.floor(Math.random() * 3)];
        this.fluteNote(f(resolve), t0 + 0.02, beat * 3.2, 0.036);
      }
    } else if (Math.random() < density) {
      const cell = MELODY_CELLS[Math.floor(Math.random() * MELODY_CELLS.length)];
      for (const [startBeat, durBeats] of cell) {
        const move = Math.floor(Math.random() * 3) - 1; // -1, 0, +1 step on the scale
        this.melodyIdx = Math.max(0, Math.min(MELODY_POOL.length - 1, this.melodyIdx + move));
        this.fluteNote(
          f(MELODY_POOL[this.melodyIdx]),
          t0 + startBeat * beat + jitter(),
          durBeats * beat * 0.96,
          0.032 + Math.random() * 0.008
        );
      }
    }
  }

  private pluckNote(freq: number, when: number, vol: number, decaySec: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.bgmBus) return;
    const body = ctx.createOscillator();
    body.type = 'triangle';
    body.frequency.setValueAtTime(freq, when);
    const harmonic = ctx.createOscillator();
    harmonic.type = 'sine';
    harmonic.frequency.setValueAtTime(freq * 2, when);

    const harmGain = ctx.createGain();
    harmGain.gain.value = 0.28;
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(3400, when);
    filter.frequency.exponentialRampToValueAtTime(900, when + decaySec * 0.6);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, when);
    gain.gain.exponentialRampToValueAtTime(vol, when + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, when + decaySec);

    body.connect(filter);
    harmonic.connect(harmGain);
    harmGain.connect(filter);
    filter.connect(gain);
    gain.connect(this.bgmBus);
    body.start(when);
    harmonic.start(when);
    body.stop(when + decaySec + 0.05);
    harmonic.stop(when + decaySec + 0.05);
  }

  private padNote(freq: number, when: number, dur: number, vol: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.bgmBus) return;
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 1400;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, when);
    gain.gain.linearRampToValueAtTime(vol, when + dur * 0.35);
    gain.gain.linearRampToValueAtTime(0.0001, when + dur);
    filter.connect(gain);
    gain.connect(this.bgmBus);
    for (const detune of [-6, 6]) {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, when);
      osc.detune.value = detune;
      osc.connect(filter);
      osc.start(when);
      osc.stop(when + dur + 0.05);
    }
  }

  private fluteNote(freq: number, when: number, dur: number, vol: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.bgmBus) return;
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, when);
    const overtone = ctx.createOscillator();
    overtone.type = 'sine';
    overtone.frequency.setValueAtTime(freq * 2, when);
    const overGain = ctx.createGain();
    overGain.gain.value = 0.16;

    // Gentle breathy vibrato that fades in after the note starts
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 5.1;
    const lfoGain = ctx.createGain();
    lfoGain.gain.setValueAtTime(0.0001, when);
    lfoGain.gain.linearRampToValueAtTime(freq * 0.007, when + Math.min(0.5, dur * 0.6));
    lfo.connect(lfoGain);
    lfoGain.connect(osc.frequency);

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 3200;
    const gain = ctx.createGain();
    const attack = 0.1;
    const release = Math.min(0.35, dur * 0.5);
    gain.gain.setValueAtTime(0.0001, when);
    gain.gain.linearRampToValueAtTime(vol, when + attack);
    gain.gain.setValueAtTime(vol * 0.9, when + Math.max(attack, dur - release));
    gain.gain.linearRampToValueAtTime(0.0001, when + dur + release);

    osc.connect(filter);
    overtone.connect(overGain);
    overGain.connect(filter);
    filter.connect(gain);
    gain.connect(this.bgmBus);
    const end = when + dur + release + 0.05;
    osc.start(when);
    overtone.start(when);
    lfo.start(when);
    osc.stop(end);
    overtone.stop(end);
    lfo.stop(end);
  }

  /* ------------------------------ Plumbing ------------------------------ */

  private armAutoUnlock(): void {
    if (typeof window === 'undefined') return;
    const unlock = (): void => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
      if (this.muted) return;
      this.ensureContext();
      this.startBgm();
      this.syncAmbience();
    };
    window.addEventListener('pointerdown', unlock, { passive: true });
    window.addEventListener('keydown', unlock, { passive: true });
  }

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    if (!this.ctx) {
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  /* ------------------------- Weather & nature ambience ------------------------- */

  private makeNoiseBuffer(ctx: AudioContext, kind: 'white' | 'pink' | 'brown', seconds: number): AudioBuffer {
    const length = Math.floor(ctx.sampleRate * seconds);
    // Generate extra samples after the loop point so the head can be cross-faded
    // into the *continuation* of the tail. Equal-power weights keep loudness
    // constant; the old tail-into-head linear fade made a ~3dB dip every loop
    // (audible as the bed "stopping for a moment" every ~11s). With this layout
    // data[length-1] -> data[0] is simply src[length-1] -> src[length] and is
    // completely continuous at the loop boundary.
    const fade = Math.min(Math.floor(ctx.sampleRate * 1.5), Math.floor(length / 4));
    const total = length + fade;
    const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const src = new Float32Array(total);
      const data = buffer.getChannelData(ch);
      if (kind === 'white') {
        for (let i = 0; i < total; i++) src[i] = Math.random() * 2 - 1;
      } else if (kind === 'brown') {
        // Leaky-integrated white noise: a soft low-frequency rumble bed for
        // heavy rain and distant thunder. Kept away from DC with a small leak.
        let last = 0;
        for (let i = 0; i < total; i++) {
          const white = Math.random() * 2 - 1;
          last = (last + 0.02 * white) / 1.02;
          src[i] = last * 3.5;
        }
      } else {
        let b0 = 0;
        let b1 = 0;
        let b2 = 0;
        let b3 = 0;
        let b4 = 0;
        let b5 = 0;
        let b6 = 0;
        for (let i = 0; i < total; i++) {
          const white = Math.random() * 2 - 1;
          b0 = 0.99886 * b0 + white * 0.0555179;
          b1 = 0.99332 * b1 + white * 0.0750759;
          b2 = 0.969 * b2 + white * 0.153852;
          b3 = 0.8665 * b3 + white * 0.3104856;
          b4 = 0.55 * b4 + white * 0.5329522;
          b5 = -0.7616 * b5 - white * 0.016898;
          src[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
          b6 = white * 0.115926;
        }
      }
      for (let i = 0; i < length; i++) {
        if (i >= fade) {
          data[i] = src[i];
          continue;
        }
        const t = fade <= 1 ? 1 : i / (fade - 1);
        const headWeight = Math.sin((t * Math.PI) / 2);
        const continuationWeight = Math.cos((t * Math.PI) / 2);
        data[i] = src[i] * headWeight + src[length + i] * continuationWeight;
      }
    }
    return buffer;
  }

  private buildAmbienceGraph(ctx: AudioContext): void {
    if (this.amb) return;
    const pink = this.makeNoiseBuffer(ctx, 'pink', 6);
    const white = this.makeNoiseBuffer(ctx, 'white', 4);
    // Dedicated, decorrelated buffers for each rain layer. Sharing one noise
    // buffer across layers (as the old rain bed + wind did) makes the result
    // sound like one static hiss; separate layers + slow movement read as rain.
    const rainRumbleBuf = this.makeNoiseBuffer(ctx, 'brown', 13);
    const rainBodyBuf = this.makeNoiseBuffer(ctx, 'pink', 11);
    const rainPatterBuf = this.makeNoiseBuffer(ctx, 'white', 9);
    const rainHissBuf = this.makeNoiseBuffer(ctx, 'white', 7);

    const loop = (buffer: AudioBuffer): AudioBufferSourceNode => {
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.loop = true;
      src.loopStart = 0;
      src.loopEnd = buffer.duration;
      return src;
    };
    const layerGain = (destination: AudioNode = ctx.destination): GainNode => {
      const g = ctx.createGain();
      g.gain.value = 0.0001;
      g.connect(destination);
      return g;
    };

    // All continuous rain layers go through one "swell" gain. A slow random
    // target on this node (see pumpAmbienceEvents) makes the downpour breathe
    // instead of sounding like a frozen white-noise sample.
    const rainSwellGain = layerGain();
    const rainLayerGain = (): GainNode => layerGain(rainSwellGain);

    // 1) Low rumble: rain on roofs and wet earth. Brown noise through a low
    //    low-pass; this fills the low end the old high-passed bed was missing.
    const rainRumbleGain = rainLayerGain();
    const rumble = loop(rainRumbleBuf);
    const rumbleHp = ctx.createBiquadFilter();
    rumbleHp.type = 'highpass';
    rumbleHp.frequency.value = 34;
    rumbleHp.Q.value = 0.5;
    const rumbleLp = ctx.createBiquadFilter();
    rumbleLp.type = 'lowpass';
    rumbleLp.frequency.value = 150;
    rumbleLp.Q.value = 0.65;
    rumble.connect(rumbleHp);
    rumbleHp.connect(rumbleLp);
    rumbleLp.connect(rainRumbleGain);
    rumble.start();

    // 2) Rain body: a light, airy wash (drizzle, not a downpour). Pink noise
    //    shaped with a soft presence bump and a slowly drifting low-pass, with
    //    a gentle floor so it never turns into a heavy roar.
    const rainBodyGain = rainLayerGain();
    const rainBody = loop(rainBodyBuf);
    const bodyHp = ctx.createBiquadFilter();
    bodyHp.type = 'highpass';
    bodyHp.frequency.value = 320;
    bodyHp.Q.value = 0.6;
    const bodyPresence = ctx.createBiquadFilter();
    bodyPresence.type = 'peaking';
    bodyPresence.frequency.value = 1100;
    bodyPresence.Q.value = 0.8;
    bodyPresence.gain.value = 2.2;
    const bodyLp = ctx.createBiquadFilter();
    bodyLp.type = 'lowpass';
    bodyLp.frequency.value = 2500;
    bodyLp.Q.value = 0.55;
    const bodyLfo = ctx.createOscillator();
    bodyLfo.frequency.value = 0.041;
    const bodyLfoDepth = ctx.createGain();
    bodyLfoDepth.gain.value = 280;
    bodyLfo.connect(bodyLfoDepth);
    bodyLfoDepth.connect(bodyLp.frequency);
    bodyLfo.start();
    rainBody.connect(bodyHp);
    bodyHp.connect(bodyPresence);
    bodyPresence.connect(bodyLp);
    bodyLp.connect(rainBodyGain);
    rainBody.start();

    // 3) Patter: brighter droplet wash on leaves and awnings, sitting above the
    //    body but below the hiss. A slow moving band-pass keeps it from being
    //    a constant hiss.
    const rainPatterGain = rainLayerGain();
    const rainPatter = loop(rainPatterBuf);
    const patterHp = ctx.createBiquadFilter();
    patterHp.type = 'highpass';
    patterHp.frequency.value = 1200;
    patterHp.Q.value = 0.5;
    const patterBp = ctx.createBiquadFilter();
    patterBp.type = 'bandpass';
    patterBp.frequency.value = 3000;
    patterBp.Q.value = 0.65;
    const patterLp = ctx.createBiquadFilter();
    patterLp.type = 'lowpass';
    patterLp.frequency.value = 7200;
    patterLp.Q.value = 0.5;
    const patterLfo = ctx.createOscillator();
    patterLfo.frequency.value = 0.03;
    const patterLfoDepth = ctx.createGain();
    patterLfoDepth.gain.value = 360;
    patterLfo.connect(patterLfoDepth);
    patterLfoDepth.connect(patterBp.frequency);
    patterLfo.start();
    rainPatter.connect(patterHp);
    patterHp.connect(patterBp);
    patterBp.connect(patterLp);
    patterLp.connect(rainPatterGain);
    rainPatter.start();

    // 4) Hiss: very high-frequency spray from drops hitting hard surfaces.
    const rainHissGain = rainLayerGain();
    const rainHiss = loop(rainHissBuf);
    const hissHp = ctx.createBiquadFilter();
    hissHp.type = 'highpass';
    hissHp.frequency.value = 7200;
    hissHp.Q.value = 0.7;
    const hissLp = ctx.createBiquadFilter();
    hissLp.type = 'lowpass';
    hissLp.frequency.value = 12000;
    hissLp.Q.value = 0.5;
    rainHiss.connect(hissHp);
    hissHp.connect(hissLp);
    hissLp.connect(rainHissGain);
    rainHiss.start();

    // Wind: pink noise through a slowly sweeping band-pass with gusting amplitude
    const windGain = layerGain();
    const windSrc = loop(pink);
    const windBp = ctx.createBiquadFilter();
    windBp.type = 'bandpass';
    windBp.frequency.value = 520;
    windBp.Q.value = 0.9;
    const gust = ctx.createGain();
    gust.gain.value = 0.65;
    const sweepLfo = ctx.createOscillator();
    sweepLfo.frequency.value = 0.07;
    const sweepDepth = ctx.createGain();
    sweepDepth.gain.value = 260;
    sweepLfo.connect(sweepDepth);
    sweepDepth.connect(windBp.frequency);
    const gustLfo = ctx.createOscillator();
    gustLfo.frequency.value = 0.13;
    const gustDepth = ctx.createGain();
    gustDepth.gain.value = 0.35;
    gustLfo.connect(gustDepth);
    gustDepth.connect(gust.gain);
    windSrc.connect(windBp);
    windBp.connect(gust);
    gust.connect(windGain);
    windSrc.start();
    sweepLfo.start();
    gustLfo.start();

    // Leaf rustle: airy mid-high band that rides the same gusts
    const leafGain = layerGain();
    const leafSrc = loop(white);
    const leafBp = ctx.createBiquadFilter();
    leafBp.type = 'bandpass';
    leafBp.frequency.value = 3600;
    leafBp.Q.value = 0.6;
    const leafGust = ctx.createGain();
    leafGust.gain.value = 0.5;
    const leafLfo = ctx.createOscillator();
    leafLfo.frequency.value = 0.19;
    const leafDepth = ctx.createGain();
    leafDepth.gain.value = 0.45;
    leafLfo.connect(leafDepth);
    leafDepth.connect(leafGust.gain);
    leafSrc.connect(leafBp);
    leafBp.connect(leafGust);
    leafGust.connect(leafGain);
    leafSrc.start();
    leafLfo.start();

    // Snow hush: muffled, almost-silent "blanket" of low-passed noise
    const snowGain = layerGain();
    const snowSrc = loop(pink);
    const snowLp = ctx.createBiquadFilter();
    snowLp.type = 'lowpass';
    snowLp.frequency.value = 420;
    snowSrc.connect(snowLp);
    snowLp.connect(snowGain);
    snowSrc.start();

    this.amb = {
      white,
      brown: rainRumbleBuf,
      rainRumble: rainRumbleGain,
      rainBody: rainBodyGain,
      rainPatter: rainPatterGain,
      rainHiss: rainHissGain,
      rainSwell: rainSwellGain,
      wind: windGain,
      leaf: leafGain,
      snow: snowGain,
      windBp,
    };
  }

  /** Target loudness of every continuous ambience layer for the current weather/season/time. */
  private ambienceTargets(): {
    rainRumble: number;
    rainBody: number;
    rainPatter: number;
    rainHiss: number;
    rainSwell: number;
    wind: number;
    leaf: number;
    snow: number;
  } {
    const t = {
      rainRumble: 0,
      rainBody: 0,
      rainPatter: 0,
      rainHiss: 0,
      rainSwell: 0,
      wind: 0,
      leaf: 0,
      snow: 0,
    };
    if (this.muted) return t;
    const cold = this.season === 'winter';
    switch (this.weather) {
      case 'rainy':
        // Light rain (小雨): the continuous bed is now only a whisper of soft
        // mid wash + a hint of low air. The white-noise "patter" and high
        // "hiss" layers are muted (user heard them as a noisy static bed);
        // sparse droplets from playDrop() carry the rain.
        t.rainRumble = 0.003;
        t.rainBody = 0.012;
        t.rainPatter = 0;
        t.rainHiss = 0;
        t.rainSwell = 1;
        // No wind layer in rain: the user wants clean, calm light rain.
        t.wind = 0;
        break;
      case 'breezy':
        // "微风" should feel like a light breath, not a windy day: roughly
        // half the previous wind level and a gentler leaf rustle.
        t.wind = cold ? 0.032 : 0.022;
        t.leaf = cold ? 0 : this.season === 'autumn' ? 0.007 : 0.0045;
        break;
      case 'snowy':
        t.snow = 0.04;
        t.wind = 0.016;
        break;
      default:
        // Sunny: only a barely-there breath of air so the town never feels dead silent
        t.wind = 0.006;
        break;
    }
    return t;
  }

  private syncAmbience(): void {
    const ctx = this.ctx;
    if (this.muted) {
      this.stopAmbiencePump();
      if (this.amb && ctx) {
        for (const g of [
          this.amb.rainRumble,
          this.amb.rainBody,
          this.amb.rainPatter,
          this.amb.rainHiss,
          this.amb.rainSwell,
          this.amb.wind,
          this.amb.leaf,
          this.amb.snow,
        ]) {
          try {
            g.gain.setTargetAtTime(0.0001, ctx.currentTime, 0.25);
          } catch {
            // Ignore transition errors
          }
        }
      }
      return;
    }
    const c = this.ensureContext();
    if (!c) return;
    this.buildAmbienceGraph(c);
    const amb = this.amb!;
    const tg = this.ambienceTargets();
    const now = c.currentTime;
    const ramp = (g: GainNode, v: number): void => {
      g.gain.setTargetAtTime(Math.max(0.0001, v), now, 0.9);
    };
    ramp(amb.rainRumble, tg.rainRumble);
    ramp(amb.rainBody, tg.rainBody);
    ramp(amb.rainPatter, tg.rainPatter);
    ramp(amb.rainHiss, tg.rainHiss);
    ramp(amb.rainSwell, tg.rainSwell);
    ramp(amb.wind, tg.wind);
    ramp(amb.leaf, tg.leaf);
    ramp(amb.snow, tg.snow);
    this.startAmbiencePump();
  }

  private startAmbiencePump(): void {
    if (this.ambTimer !== null) return;
    this.ambTimer = window.setInterval(() => this.pumpAmbienceEvents(), 180);
  }

  private stopAmbiencePump(): void {
    if (this.ambTimer !== null) {
      window.clearInterval(this.ambTimer);
      this.ambTimer = null;
    }
  }

  private due(key: string, minMs: number, maxMs: number): boolean {
    const now = performance.now();
    const next = this.nextEventAt.get(key) ?? now + Math.random() * minMs;
    if (now < next) {
      this.nextEventAt.set(key, next);
      return false;
    }
    this.nextEventAt.set(key, now + minMs + Math.random() * (maxMs - minMs));
    return true;
  }

  private pumpAmbienceEvents(): void {
    const ctx = this.ctx;
    if (!ctx || !this.amb || this.muted || ctx.state !== 'running') return;
    const w = this.weather;
    const season = this.season;

    if (w === 'rainy') {
      // Light rain: only ~3.5–4 soft drops per second (at the 180ms pump).
      // Each call picks a filtered noise "pat", a tiny bright tick or a quiet
      // puddle plink; see playDrop. The old 2–5 drops per pump felt like a
      // downpour.
      const roll = Math.random();
      const drops = roll < 0.55 ? 1 : roll < 0.78 ? 2 : 0;
      for (let i = 0; i < drops; i++) {
        if (Math.random() < 0.85) this.playDrop(ctx);
      }
      // Very slow, gentle loudness swell so the drizzle breathes instead of
      // sitting at one fixed volume. ~0.90–1.08 around the base targets.
      if (this.due('rainSwell', 5500, 12000)) {
        const level = 0.9 + Math.random() * 0.18;
        try {
          this.amb.rainSwell.gain.setTargetAtTime(level, ctx.currentTime, 2.2);
        } catch {
          // Ignore automation errors
        }
      }
      // Light rain rarely has thunder; keep only an occasional distant rumble.
      if (this.due('thunder', 90000, 180000)) this.playThunder(ctx);
    }

    if (!this.night && (w === 'sunny' || w === 'breezy') && season !== 'winter') {
      const range: [number, number] =
        season === 'spring' ? [2600, 7000] : season === 'summer' ? [3200, 8000] : [6500, 15000];
      if (this.due('bird', range[0], range[1])) this.playBird(ctx);
    }

    if (this.night && w !== 'rainy' && w !== 'snowy' && (season === 'spring' || season === 'summer')) {
      if (this.due('cricket', season === 'summer' ? 520 : 1100, season === 'summer' ? 1100 : 2400)) {
        this.playCricket(ctx);
      }
    }

    if (this.night && w === 'sunny' && season === 'autumn' && this.due('owl', 22000, 52000)) {
      this.playOwl(ctx);
    }

    if (w === 'snowy' && this.due('twinkle', 3800, 9500)) {
      this.playSnowTwinkle(ctx);
    }
  }

  private panner(ctx: AudioContext, pan: number): AudioNode {
    if (typeof ctx.createStereoPanner === 'function') {
      const p = ctx.createStereoPanner();
      p.pan.value = pan;
      p.connect(ctx.destination);
      return p;
    }
    return ctx.destination;
  }

  private playDrop(ctx: AudioContext): void {
    const amb = this.amb;
    if (!amb) return;
    const t = ctx.currentTime + Math.random() * 0.18;
    const out = this.panner(ctx, Math.random() * 1.8 - 0.9);
    const roll = Math.random();

    if (roll < 0.72) {
      // Soft "pat": a drop landing on a leaf, awning or wet pavement. Noise
      // through a short resonant band-pass sounds far more like water than the
      // old pure-sine pings (which read as tiny electronic beeps).
      const src = ctx.createBufferSource();
      src.buffer = amb.white;
      src.playbackRate.value = 0.6 + Math.random() * 0.55;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 550 + Math.random() * 950;
      bp.Q.value = 0.9 + Math.random() * 0.9;
      const gain = ctx.createGain();
      const peak = 0.028 + Math.random() * 0.032;
      const dur = 0.09 + Math.random() * 0.085;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(peak, t + 0.01 + Math.random() * 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      src.connect(bp);
      bp.connect(gain);
      gain.connect(out);
      src.start(t, Math.random() * 3.0, dur + 0.03);
      src.stop(t + dur + 0.05);
    } else if (roll < 0.86) {
      // Bright tick: water bouncing off a window, tin roof or stone.
      const src = ctx.createBufferSource();
      src.buffer = amb.white;
      src.playbackRate.value = 0.85 + Math.random() * 0.4;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 2600 + Math.random() * 2100;
      bp.Q.value = 2.0 + Math.random() * 1.6;
      const gain = ctx.createGain();
      const peak = 0.012 + Math.random() * 0.018;
      const dur = 0.03 + Math.random() * 0.03;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(peak, t + 0.003);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      src.connect(bp);
      bp.connect(gain);
      gain.connect(out);
      src.start(t, Math.random() * 3.2, dur + 0.02);
      src.stop(t + dur + 0.04);
    } else {
      // Puddle plink: a small pitched "bloop" with a fast downward bend. Kept
      // rare and quiet; it adds droplets without turning the rain into beeps.
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      const f = 700 + Math.random() * 900;
      const dur = 0.08 + Math.random() * 0.07;
      osc.frequency.setValueAtTime(f, t);
      osc.frequency.exponentialRampToValueAtTime(f * (0.58 + Math.random() * 0.18), t + 0.065);
      const gain = ctx.createGain();
      const peak = 0.005 + Math.random() * 0.007;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(peak, t + 0.005);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(gain);
      gain.connect(out);
      osc.start(t);
      osc.stop(t + dur + 0.02);
    }
  }

  private playThunder(ctx: AudioContext): void {
    const amb = this.amb;
    if (!amb) return;
    const t = ctx.currentTime + 0.08 + Math.random() * 0.35;
    const out = this.panner(ctx, Math.random() * 0.8 - 0.4);
    const duration = 5.2 + Math.random() * 2.4;

    // Deep rolling rumble built from brown noise; filter closes slowly and the
    // envelope has two swells like a far-off thunder cell.
    const rumble = ctx.createBufferSource();
    rumble.buffer = amb.brown;
    rumble.loop = true;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(170 + Math.random() * 60, t);
    lp.frequency.exponentialRampToValueAtTime(65, t + duration * 0.8);
    lp.Q.value = 0.55;
    const g = ctx.createGain();
    const peak = 0.03 + Math.random() * 0.025;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(peak * 0.42, t + 0.35 + Math.random() * 0.4);
    g.gain.linearRampToValueAtTime(peak, t + 1.0);
    g.gain.exponentialRampToValueAtTime(peak * 0.42, t + 1.9);
    g.gain.linearRampToValueAtTime(peak * 0.66, t + 2.6);
    g.gain.exponentialRampToValueAtTime(0.0001, t + duration);
    rumble.connect(lp);
    lp.connect(g);
    g.connect(out);
    rumble.start(t, Math.random() * 3, duration + 0.2);
    rumble.stop(t + duration + 0.1);

    // A faint, distant crackle trailing the first swell; keeps it from being
    // just a low-frequency wobble.
    const crackle = ctx.createBufferSource();
    crackle.buffer = amb.white;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 280 + Math.random() * 280;
    bp.Q.value = 0.7;
    const cg = ctx.createGain();
    const ct = t + 0.6 + Math.random() * 0.8;
    const cp = 0.006 + Math.random() * 0.008;
    cg.gain.setValueAtTime(0.0001, ct);
    cg.gain.linearRampToValueAtTime(cp, ct + 0.22);
    cg.gain.exponentialRampToValueAtTime(0.0001, ct + 1.6);
    crackle.connect(bp);
    bp.connect(cg);
    cg.connect(out);
    crackle.start(ct, Math.random() * 2, 1.8);
    crackle.stop(ct + 1.9);
  }

  private playBird(ctx: AudioContext): void {
    const t0 = ctx.currentTime + 0.05;
    const out = this.panner(ctx, Math.random() * 1.8 - 0.9);
    const base = 2300 + Math.random() * 2000;
    const notes = 2 + Math.floor(Math.random() * 4);
    const style = Math.random();
    for (let i = 0; i < notes; i++) {
      const t = t0 + i * (0.09 + Math.random() * 0.05);
      const f0 = base * (1 + (style < 0.5 ? i * 0.07 : -i * 0.05) + (Math.random() - 0.5) * 0.06);
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(f0, t);
      osc.frequency.exponentialRampToValueAtTime(f0 * (style < 0.5 ? 1.25 : 0.8), t + 0.08);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.011, t + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.1);
      osc.connect(g);
      g.connect(out);
      osc.start(t);
      osc.stop(t + 0.12);
    }
  }

  private playCricket(ctx: AudioContext): void {
    const t0 = ctx.currentTime + 0.05;
    const out = this.panner(ctx, Math.random() * 1.6 - 0.8);
    const f = 4100 + Math.random() * 500;
    for (let i = 0; i < 3; i++) {
      const t = t0 + i * 0.06;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = f;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.0038, t + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.032);
      osc.connect(g);
      g.connect(out);
      osc.start(t);
      osc.stop(t + 0.04);
    }
  }

  private playOwl(ctx: AudioContext): void {
    const t0 = ctx.currentTime + 0.05;
    const out = this.panner(ctx, Math.random() * 1.2 - 0.6);
    const hoots: Array<[number, number]> = [
      [0, 0.34],
      [0.52, 0.5],
    ];
    for (const [dt, dur] of hoots) {
      const t = t0 + dt;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(390, t);
      osc.frequency.exponentialRampToValueAtTime(330, t + dur);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(0.012, t + 0.08);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(g);
      g.connect(out);
      osc.start(t);
      osc.stop(t + dur + 0.05);
    }
  }

  private playSnowTwinkle(ctx: AudioContext): void {
    const t = ctx.currentTime + 0.05;
    const out = this.panner(ctx, Math.random() * 1.4 - 0.7);
    const freqs = [1568, 1760, 2093, 2349, 2637];
    const f = freqs[Math.floor(Math.random() * freqs.length)];
    for (const [mult, vol] of [[1, 0.0065], [2.01, 0.0018]] as Array<[number, number]>) {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = f * mult;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(vol, t + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 1.9);
      osc.connect(g);
      g.connect(out);
      osc.start(t);
      osc.stop(t + 2);
    }
  }
}
