const AudioEngine = (() => {
  // Contexto propio antes de crear ningún nodo. Con el 'interactive' por
  // defecto el navegador usa el buffer de salida más chico (~10 ms en
  // Windows) y cualquier pico del hilo de audio se oye como un corte;
  // 'playback' solo lo sube a 20 ms, así que se pide en segundos. 40 ms: con
  // una pieza densa pasa de ~140 cortes en 12 s a 0–2, igual que con 60, y con
  // más buffer getOutputTimestamp (reloj de midi.js) da muchas lecturas malas.
  // Aquí nada necesita respuesta instantánea (todo se programa por adelantado)
  // y midi.js descuenta la latencia. lookAhead tiene que cubrir de sobra un buffer
  // (currentTime avanza a saltos de ese tamaño) más el intervalo del reloj de
  // Tone (50 ms) y un frame lento del hilo principal.
  // OJO: Tone.Transport, Tone.Draw y Tone.context quedan atados al contexto con
  // que cargó la librería, no a este: usar siempre Tone.getTransport(),
  // Tone.getDraw() y Tone.getContext(). Mezclarlos deja el reloj en un
  // AudioContext y los sintes en otro, con horas distintas. El true descarta
  // el contexto original, que si no seguía abierto procesando en vacío
  try {
    Tone.setContext(new Tone.Context({ latencyHint: 0.04, lookAhead: 0.2 }), true);
  } catch (e) { /* se queda el contexto por defecto */ }

  function nativeContext() {
    const raw = Tone.getContext().rawContext;
    return raw && (raw._nativeAudioContext || raw._nativeContext);
  }

  // Segundos entre la hora de un evento en el contexto y el momento en que se
  // oye: lo que hay que atrasar el cursor para que vaya con el sonido. Con el
  // audio local apagado manda el MIDI, que sale a la hora del contexto
  function visualDelay() {
    if (!enabled) return 0;
    const native = nativeContext();
    return (native && native.outputLatency) || 0;
  }

  let masterGain = null;
  let limiter = null;
  let reverb = null;
  let delay = null;
  let masterMeter = null;
  // Retornos de los auxiliares (0 reverb, 1 delay): bus→gain→master. El
  // estado vive fuera del grafo porque este se crea tarde (ensureGraph)
  const returnState = [{ level: 1, muted: false }, { level: 1, muted: false }];
  let returns = [];
  let tracks = [];
  let contextStarted = false;
  // Render local WebAudio; se puede apagar desde el topbar cuando la salida
  // deseada es solo MIDI. El Transport sigue corriendo: es el reloj de la app
  let enabled = true;

  // Subdivisiones rítmicas disponibles para el delay, de más lenta a más rápida.
  // El tiempo va atado al tempo, pero Tone lo convierte a segundos al asignarlo,
  // así que hay que re-evaluarlo en cada cambio de BPM (ver setTempo)
  const DELAY_SUBDIVISIONS = [
    { time: '1n', label: '1' },
    { time: '2n.', label: '1/2·' },
    { time: '2n', label: '1/2' },
    { time: '4n.', label: '1/4·' },
    { time: '4n', label: '1/4' },
    { time: '8n.', label: '1/8·' },
    { time: '8n', label: '1/8' },
    { time: '16n.', label: '1/16·' },
    { time: '16n', label: '1/16' },
    { time: '32n', label: '1/32' }
  ];
  const DEFAULT_DELAY_SUBDIVISION = 5; // '8n.'
  let delayTime = DELAY_SUBDIVISIONS[DEFAULT_DELAY_SUBDIVISION].time;
  const DEFAULT_DELAY_FEEDBACK = 0.35;
  let delayFeedback = DEFAULT_DELAY_FEEDBACK;
  const DEFAULT_REVERB_DECAY = 3; // segundos
  let reverbDecay = DEFAULT_REVERB_DECAY;
  const DEFAULT_MASTER_VOLUME = 0.6;
  // Rampa de mute: corta para responder en el acto, sin click
  const MUTE_RAMP = 0.02;

  const PRESETS = {
    Synth: () => new Tone.Synth({ oscillator: { type: 'sine' }, envelope: { attack: 0.01, decay: 0.1, sustain: 0.5, release: 0.2 } }),
    FMSynth: () => new Tone.FMSynth({ harmonicity: 2, modulationIndex: 2, envelope: { attack: 0.01, decay: 0.1, sustain: 0.5, release: 0.2 }, modulationEnvelope: { attack: 0.01, decay: 0.1, sustain: 0.5, release: 0.2 } }),
    AMSynth: () => new Tone.AMSynth({ harmonicity: 2, oscillator: { type: 'sine' }, envelope: { attack: 0.01, decay: 0.1, sustain: 0.5, release: 0.2 }, modulation: { type: 'square' }, modulationEnvelope: { attack: 0.01, decay: 0.1, sustain: 0.5, release: 0.2 } }),
    MonoSynth: () => new Tone.MonoSynth({ filterEnvelope: { attack: 0.01, decay: 0.1, sustain: 0.5, release: 0.2 }, envelope: { attack: 0.01, decay: 0.1, sustain: 0.5, release: 0.2 }, oscillator: { type: 'sawtooth' } }),
    SynthPair: () => new Tone.PolySynth(Tone.Synth, { oscillator: { type: 'triangle' }, envelope: { attack: 0.01, decay: 0.1, sustain: 0.5, release: 0.2 } }),
    // Cuerda pulsada (Karplus-Strong): ignora la velocity
    PluckSynth: () => new Tone.PluckSynth({ attackNoise: 1, dampening: 4000, resonance: 0.9, release: 1 }),
    // Membrana afinada: caída de altura al atacar, entre tom y kalimba
    MembraneSynth: () => new Tone.MembraneSynth({ pitchDecay: 0.03, octaves: 2, oscillator: { type: 'triangle' }, envelope: { attack: 0.002, decay: 0.5, sustain: 0.05, release: 0.8 } }),
    // Dos voces de sierra filtradas, casi al unísono y con vibrato: lead grueso
    DuoSynth: () => new Tone.DuoSynth({
      harmonicity: 1.005, vibratoAmount: 0.15, vibratoRate: 5,
      voice0: { oscillator: { type: 'sawtooth' }, envelope: { attack: 0.01, decay: 0.2, sustain: 0.6, release: 0.3 }, filterEnvelope: { attack: 0.01, decay: 0.3, sustain: 0.4, release: 0.3, baseFrequency: 300, octaves: 3 } },
      voice1: { oscillator: { type: 'sawtooth' }, envelope: { attack: 0.01, decay: 0.2, sustain: 0.6, release: 0.3 }, filterEnvelope: { attack: 0.01, decay: 0.3, sustain: 0.4, release: 0.3, baseFrequency: 300, octaves: 3 } }
    })
  };

  // Voces de fábrica con carácter: un motor de PRESETS con parámetros y cadena
  // de inserción, en el mismo formato { base, params, chain } que los presets
  // de usuario. params.volume hace de compensación de sonoridad (como
  // PRESET_TRIMS) y se mide igual
  const VOICES = {
    EPiano: { label: 'Piano eléctrico', base: 'FMSynth',
      params: { volume: 14, harmonicity: 1, modulationIndex: 7, oscillator: { type: 'sine' }, modulation: { type: 'sine' },
        envelope: { attack: 0.003, decay: 1.6, sustain: 0.15, release: 0.9 },
        modulationEnvelope: { attack: 0.002, decay: 0.35, sustain: 0.05, release: 0.4 } },
      chain: [{ type: 'Tremolo', params: { frequency: 3.5, depth: 0.3, wet: 1 } }] },
    Bell: { label: 'Campana', base: 'FMSynth',
      params: { volume: 9, harmonicity: 3.5, modulationIndex: 12, oscillator: { type: 'sine' }, modulation: { type: 'sine' },
        envelope: { attack: 0.002, decay: 2.5, sustain: 0, release: 2.5 },
        modulationEnvelope: { attack: 0.002, decay: 1.2, sustain: 0, release: 1 } },
      chain: [] },
    Marimba: { label: 'Marimba', base: 'FMSynth',
      params: { volume: 11, harmonicity: 4, modulationIndex: 3, oscillator: { type: 'sine' }, modulation: { type: 'sine' },
        envelope: { attack: 0.002, decay: 0.5, sustain: 0, release: 0.4 },
        modulationEnvelope: { attack: 0.002, decay: 0.08, sustain: 0, release: 0.1 } },
      chain: [] },
    Organ: { label: 'Órgano', base: 'FMSynth',
      params: { volume: 3, harmonicity: 2, modulationIndex: 1.2, oscillator: { type: 'sine' }, modulation: { type: 'sine' },
        envelope: { attack: 0.01, decay: 0.05, sustain: 0.9, release: 0.15 },
        modulationEnvelope: { attack: 0.01, decay: 0.1, sustain: 1, release: 0.15 } },
      chain: [{ type: 'Chorus', params: { frequency: 5, delayTime: 2.5, depth: 0.4, wet: 0.4 } }] },
    Pad: { label: 'Pad etéreo', base: 'SynthPair',
      params: { volume: -4.5, oscillator: { type: 'triangle' },
        envelope: { attack: 0.06, decay: 0.4, sustain: 0.7, release: 2.5 } },
      chain: [
        { type: 'AutoFilter', params: { frequency: 0.15, baseFrequency: 300, octaves: 3, depth: 0.6, wet: 1 } },
        { type: 'Chorus', params: { frequency: 0.5, delayTime: 4, depth: 0.4, wet: 0.35 } },
        { type: 'StereoWidener', params: { width: 0.62 } }
      ] },
    // Cuerdas: sierras desafinadas polifónicas, ataque lento y cola larga,
    // paso bajo para que no tapen las melodías. Pensadas para la pista de
    // acordes tenidos (Pad), que necesita polifonía
    Strings: { label: 'Cuerdas', base: 'SynthPair',
      params: { volume: 0, oscillator: { type: 'fatsawtooth', count: 3, spread: 18 },
        envelope: { attack: 0.5, decay: 0.6, sustain: 0.85, release: 2.8 } },
      chain: [
        { type: 'Filter', params: { type: 'lowpass', frequency: 1400, Q: 0.5 } },
        { type: 'Chorus', params: { frequency: 0.4, delayTime: 3.5, depth: 0.35, wet: 0.35 } },
        { type: 'StereoWidener', params: { width: 0.62 } }
      ] },
    Supersaw: { label: 'Supersaw', base: 'Synth',
      params: { volume: 2, oscillator: { type: 'fatsawtooth' },
        envelope: { attack: 0.01, decay: 0.2, sustain: 0.6, release: 0.4 } },
      chain: [{ type: 'Filter', params: { type: 'lowpass', frequency: 2500, Q: 0.7 } }] }
  };

  // Compensación de sonoridad por preset (dB sobre synth.volume), medida por RMS
  // con render offline (notas C3/C4/C5, velocity 0.7) hacia un objetivo común
  // de ~0.13; sin esto hay hasta 16 dB de diferencia entre presets. En los
  // percusivos (pulsada, membrana, campana, marimba) el RMS medio subestima lo
  // que se oye y su trim se recorta para que el pico no pase de ~0.8 (MonoSynth)
  const PRESET_TRIMS = { Synth: -3, FMSynth: 7, AMSynth: 13, MonoSynth: 0, SynthPair: -1.5, PluckSynth: 5, MembraneSynth: 3, DuoSynth: -5 };

  // Presets ricos en armónicos para la pista grave (Composer.trackRegisters
  // −1): una senoidal en Do2 apenas suena en altavoces normales, mientras que
  // la sierra filtrada y la FM se oyen por sus armónicos aunque falte la
  // fundamental. App solo los impone cuando el preset de la pista es aleatorio
  const BASS_PRESETS = ['MonoSynth', 'FMSynth', 'DuoSynth'];

  // Presets polifónicos para la pista de acordes tenidos (Pad): App los
  // sortea para ella cuando su preset es aleatorio
  const PAD_PRESETS = ['Strings', 'Pad'];

  // Kits de percusión sintetizada para la pista Drums (sin samples). No son
  // motores del editor de sintes ni entran en PRESETS: solo los elige la pista
  // de percusión (DRUM_KITS). Cada voz: parámetros de su sinte, `level` (dB)
  // y, en las de membrana, `freq` (Hz) y `dur` (s). Las de ruido pasan por un
  // filtro propio, que se come casi toda la energía del hi-hat: su `level` no es
  // comparable al de las demás. volume: compensación del kit entero (dB)
  const KITS = {
    Kit808: { label: 'Kit electrónico', volume: -4,
      kick: { freq: 48, dur: 0.5, level: -5,
        synth: { pitchDecay: 0.05, octaves: 5, oscillator: { type: 'sine' }, envelope: { attack: 0.001, decay: 0.5, sustain: 0, release: 0.1 } } },
      snare: { level: -9, decay: 0.16, filter: { type: 'highpass', frequency: 1500, Q: 0.7 },
        body: { freq: 190, dur: 0.1, level: -8,
          synth: { pitchDecay: 0.02, octaves: 1.5, oscillator: { type: 'sine' }, envelope: { attack: 0.001, decay: 0.1, sustain: 0, release: 0.05 } } } },
      hat: { level: -3, closed: 0.035, open: 0.28, filter: { type: 'highpass', frequency: 8000, Q: 0.7 } },
      crash: { level: -17, decay: 1.4, filter: { type: 'highpass', frequency: 5000, Q: 0.5 } },
      tom: { freqs: [180, 130, 95], dur: 0.3, level: -3,
        synth: { pitchDecay: 0.06, octaves: 2.5, oscillator: { type: 'sine' }, envelope: { attack: 0.001, decay: 0.3, sustain: 0, release: 0.1 } } } },
    KitAcoustic: { label: 'Kit acústico', volume: -4,
      kick: { freq: 60, dur: 0.25, level: -5,
        synth: { pitchDecay: 0.02, octaves: 3.5, oscillator: { type: 'sine' }, envelope: { attack: 0.001, decay: 0.25, sustain: 0, release: 0.08 } } },
      snare: { level: -8, decay: 0.2, filter: { type: 'bandpass', frequency: 2500, Q: 0.6 },
        body: { freq: 210, dur: 0.12, level: -6,
          synth: { pitchDecay: 0.015, octaves: 1.2, oscillator: { type: 'triangle' }, envelope: { attack: 0.001, decay: 0.12, sustain: 0, release: 0.05 } } } },
      hat: { level: -4, closed: 0.05, open: 0.35, filter: { type: 'highpass', frequency: 6500, Q: 0.7 } },
      crash: { level: -16, decay: 1.8, filter: { type: 'highpass', frequency: 3500, Q: 0.5 } },
      tom: { freqs: [200, 150, 110], dur: 0.35, level: -3,
        synth: { pitchDecay: 0.04, octaves: 1.5, oscillator: { type: 'sine' }, envelope: { attack: 0.001, decay: 0.35, sustain: 0, release: 0.1 } } } },
    // Percusión de mano: tambor grave, golpe seco con cuerpo, shaker y congas
    KitHand: { label: 'Percusión de mano', volume: -3,
      kick: { freq: 85, dur: 0.22, level: -5,
        synth: { pitchDecay: 0.015, octaves: 1.5, oscillator: { type: 'sine' }, envelope: { attack: 0.001, decay: 0.22, sustain: 0, release: 0.08 } } },
      snare: { level: -14, decay: 0.05, filter: { type: 'bandpass', frequency: 1800, Q: 2 },
        body: { freq: 330, dur: 0.09, level: -4,
          synth: { pitchDecay: 0.008, octaves: 1, oscillator: { type: 'sine' }, envelope: { attack: 0.001, decay: 0.09, sustain: 0, release: 0.04 } } } },
      hat: { level: -7, attack: 0.008, closed: 0.045, open: 0.12, filter: { type: 'highpass', frequency: 5000, Q: 0.7 } },
      crash: { level: -20, attack: 0.02, decay: 0.5, filter: { type: 'highpass', frequency: 6000, Q: 0.5 } },
      tom: { freqs: [392, 294, 220], dur: 0.2, level: -4,
        synth: { pitchDecay: 0.01, octaves: 1, oscillator: { type: 'sine' }, envelope: { attack: 0.001, decay: 0.2, sustain: 0, release: 0.08 } } } }
  };
  const DRUM_KITS = Object.keys(KITS);
  const HAT_OPEN_GAIN = 0.65;

  // Kit: varias voces de Tone tras un único nodo de salida, con la interfaz
  // que el resto del motor espera de un sinte (volume, connect, disconnect,
  // dispose, set, get). No se toca con triggerAttackRelease sino con
  // hit(midi, time, velocity): la nota General MIDI elige la voz (playNote)
  function makeKit(name) {
    const kit = KITS[name] || KITS[DRUM_KITS[0]];
    const out = new Tone.Volume(kit.volume || 0);
    const nodes = [out];
    const keep = node => { nodes.push(node); return node; };
    const membrane = spec => {
      const synth = keep(new Tone.MembraneSynth(spec.synth));
      synth.volume.value = spec.level || 0;
      synth.connect(out);
      return synth;
    };
    const noise = (spec, decay) => {
      const filter = keep(new Tone.Filter(spec.filter));
      filter.connect(out);
      const synth = keep(new Tone.NoiseSynth({
        noise: { type: 'white' },
        envelope: { attack: spec.attack || 0.001, decay, sustain: 0, release: 0.03 }
      }));
      synth.volume.value = spec.level || 0;
      synth.connect(filter);
      return synth;
    };
    const kick = membrane(kit.kick);
    const tom = membrane(kit.tom);
    const snare = noise(kit.snare, kit.snare.decay);
    const body = membrane(kit.snare.body);
    const hat = noise(kit.hat, kit.hat.closed);
    const crash = noise(kit.crash, kit.crash.decay);
    const toms = { 50: 0, 47: 1, 43: 2 };

    function hit(midi, time, velocity) {
      if (midi === 36) {
        kick.triggerAttackRelease(kit.kick.freq, kit.kick.dur, time, velocity);
      } else if (midi === 38) {
        snare.triggerAttackRelease(kit.snare.decay, time, velocity);
        body.triggerAttackRelease(kit.snare.body.freq, kit.snare.body.dur, time, velocity);
      } else if (midi === 42 || midi === 46) {
        // una sola voz para cerrado y abierto: el cerrado corta al abierto. La
        // caída se fija por golpe (rige desde el siguiente disparo)
        const decay = midi === 46 ? kit.hat.open : kit.hat.closed;
        hat.envelope.decay = decay;
        // el abierto suena más por durar más: se atenúa para igualarlo al cerrado
        hat.triggerAttackRelease(decay, time, midi === 46 ? velocity * HAT_OPEN_GAIN : velocity);
      } else if (midi === 49) {
        crash.triggerAttackRelease(kit.crash.decay, time, velocity);
      } else if (toms[midi] !== undefined) {
        tom.triggerAttackRelease(kit.tom.freqs[toms[midi]], kit.tom.dur, time, velocity);
      }
    }

    return {
      hit,
      volume: out.volume,
      connect: dest => out.connect(dest),
      disconnect: () => out.disconnect(),
      dispose: () => {
        for (const node of nodes) {
          try { node.dispose(); } catch (e) { /* ignore */ }
        }
      },
      set: () => {},
      get: () => ({})
    };
  }

  // Definición { base, params, chain } de un nombre de fábrica (motor, voz o
  // kit), copia nueva en cada llamada para que el editor pueda modificarla
  function presetDef(name) {
    const voice = VOICES[name];
    if (voice) return JSON.parse(JSON.stringify({ base: voice.base, params: voice.params, chain: voice.chain }));
    return { base: PRESETS[name] || KITS[name] ? name : 'Synth', params: null, chain: [] };
  }

  function presetLabel(name) {
    if (KITS[name]) return KITS[name].label;
    return VOICES[name] ? VOICES[name].label : name;
  }

  // Catálogo de efectos de inserción por pista (cadena sinte→fx→panner).
  // Los nombres deben coincidir con FX_SCHEMAS de syntheditor.js
  const EFFECTS = {
    Filter: opts => new Tone.Filter(opts),
    AutoFilter: opts => new Tone.AutoFilter(opts),
    Chorus: opts => new Tone.Chorus(opts),
    Phaser: opts => new Tone.Phaser(opts),
    Tremolo: opts => new Tone.Tremolo(opts),
    Vibrato: opts => new Tone.Vibrato(opts),
    Distortion: opts => new Tone.Distortion(opts),
    BitCrusher: opts => new Tone.BitCrusher(opts),
    // Ensanchador estéreo (mid/side): 0.5 deja la imagen igual, más abre los
    // lados y baja el centro. Solo actúa sobre una señal ya estéreo (tras un
    // chorus): una mono no tiene lados que abrir
    StereoWidener: opts => new Tone.StereoWidener(opts)
  };

  // Efectos que convierten la señal en estéreo: con alguno en la cadena el
  // paneo de la pista pasa a balance estéreo (wireTrack)
  const STEREO_EFFECTS = new Set(['Chorus', 'Phaser', 'Tremolo', 'StereoWidener']);

  function makeEffect(spec) {
    const factory = EFFECTS[spec.type];
    if (!factory) return null;
    const node = factory(spec.params || {});
    // AutoFilter, Chorus y Tremolo llevan un LFO que hay que arrancar a mano
    if (typeof node.start === 'function') node.start();
    return node;
  }

  // Nodos de la cadena y sus flags de bypass, alineados por índice (el
  // índice es el slot de setTrackEffectParams y setInsertBypass)
  function buildInserts(specs) {
    const chain = [];
    const bypass = [];
    for (const spec of specs || []) {
      const node = makeEffect(spec);
      if (!node) continue;
      chain.push(node);
      bypass.push(!!spec.bypass);
    }
    return { chain, bypass };
  }

  function buildChain(preset) {
    const def = typeof preset === 'string' ? presetDef(preset) : preset;
    return buildInserts(def && def.chain);
  }

  // Medidor de dos canales (Tone lo separa con un Split, un analizador por
  // canal): getValue da [L, R] en dB
  function makeMeter() {
    return new Tone.Meter({ channelCount: 2, normalRange: false, smoothing: 0.8 });
  }

  function applyReturn(aux) {
    const ret = returns[aux];
    if (!ret) return;
    const st = returnState[aux];
    ret.gain.gain.rampTo(st.muted ? 0 : st.level, MUTE_RAMP);
  }

  // Impulsional de la reverb: la misma de Tone.Reverb (ruido blanco con caída
  // exponencial, estéreo) pero cortada donde ya bajó 80 dB. La de Tone ocupa
  // todo el decay aunque su constante de tiempo sea mucho menor (0,42 s para
  // un decay de 8,3): más de la mitad de la convolución, el nodo más caro del
  // grafo, se iba en una cola inaudible. La ganancia es la que daría la
  // normalización del ConvolverNode a la impulsional entera, que depende del
  // largo: por eso se calcula aquí con normalize: false
  const REVERB_PREDELAY = 0.01;
  const REVERB_FLOOR = Math.log(1e4); // 80 dB, en constantes de tiempo

  function updateImpulse() {
    const rate = Tone.getContext().sampleRate;
    const tau = Math.log(reverbDecay + 1) / Math.log(200);
    const fullLength = Math.ceil((reverbDecay + REVERB_PREDELAY) * rate);
    const start = Math.round(REVERB_PREDELAY * rate);
    const length = Math.min(fullLength, start + Math.ceil(tau * REVERB_FLOOR * rate));
    const buffer = Tone.getContext().createBuffer(2, length, rate);
    const step = Math.exp(-1 / (tau * rate));
    const fade = Math.round(0.05 * rate); // sin escalón en el corte
    let energy = 0;
    for (let ch = 0; ch < 2; ch++) {
      const data = buffer.getChannelData(ch);
      let env = 1;
      for (let i = start; i < length; i++) {
        data[i] = (Math.random() * 2 - 1) * env * Math.min(1, (length - i) / fade);
        energy += data[i] * data[i];
        env *= step;
      }
    }
    const scale = 0.00125 * (44100 / rate) / Math.sqrt(energy / (2 * fullLength));
    for (let ch = 0; ch < 2; ch++) {
      const data = buffer.getChannelData(ch);
      for (let i = start; i < length; i++) data[i] *= scale;
    }
    reverb.buffer = new Tone.ToneAudioBuffer(buffer);
  }

  function ensureGraph() {
    if (masterGain) return;
    // Limitador al final de la cadena: con varias pistas sumándose (sobre todo
    // senoidales puras) la suma pasa de 0 dBFS y el DAC recorta con distorsión dura
    limiter = new Tone.Limiter(-1).toDestination();
    masterGain = new Tone.Gain(DEFAULT_MASTER_VOLUME).connect(limiter);
    // Medidor tras el limitador: lo que sale de verdad
    masterMeter = makeMeter();
    limiter.connect(masterMeter);
    reverb = new Tone.Convolver({ normalize: false });
    updateImpulse();
    delay = new Tone.PingPongDelay({ delayTime, feedback: delayFeedback, wet: 1 });
    returns = [reverb, delay].map((bus, aux) => {
      const st = returnState[aux];
      const gain = new Tone.Gain(st.muted ? 0 : st.level).connect(masterGain);
      const meter = makeMeter();
      gain.connect(meter);
      bus.connect(gain);
      return { gain, meter };
    });
  }

  // Requiere gesto del usuario; se llama desde Play
  async function init() {
    if (contextStarted) return;
    try {
      await Tone.start();
      contextStarted = true;
    } catch (e) {
      console.error('Tone.js no puede inicializarse. Abre el archivo desde un servidor HTTP (localhost) o HTTPS, no desde file://', e);
    }
  }

  // Sin gesto previo del usuario el navegador deja el contexto suspendido
  // (salvo políticas de autoplay permisivas, p. ej. un kiosco con
  // --autoplay-policy=no-user-gesture-required)
  function isRunning() {
    return Tone.getContext().state === 'running';
  }

  // preset: nombre de fábrica o definición { base, params, chain } (preset de
  // usuario o edición en vivo del editor de sintes)
  function makeSynth(preset) {
    const def = typeof preset === 'string' ? presetDef(preset) : preset;
    // kit de percusión: lleva su propia compensación y no admite parámetros
    if (KITS[def.base]) return makeKit(def.base);
    const factory = PRESETS[def.base] || PRESETS.Synth;
    const synth = factory();
    const params = def.params ? { ...def.params } : null;
    // volume siempre directo al nodo de salida: en PolySynth set() lo repartiría
    // a las voces y dejaría intacta la salida, que es donde vive el trim
    if (params && params.volume !== undefined) {
      synth.volume.value = params.volume;
      delete params.volume;
    } else {
      const trim = PRESET_TRIMS[PRESETS[def.base] ? def.base : 'Synth'];
      if (trim) synth.volume.value = trim;
    }
    if (params && Object.keys(params).length) synth.set(params);
    return synth;
  }

  // Conecta sinte→cadena de inserción→panner; el paneo va antes del canal (y
  // por tanto de los envíos) para que reverb y delay conserven la posición
  // estéreo de la pista. Los inserts en bypass se saltan reconectando (EQ3 o
  // Filter no tienen wet)
  function wireTrack(track) {
    try { track.synth.disconnect(); } catch (e) { /* ignore */ }
    for (const node of track.chain) {
      try { node.disconnect(); } catch (e) { /* ignore */ }
    }
    const active = track.chain.filter((node, i) => !track.bypass[i]);
    let prev = track.synth;
    for (const node of active) {
      prev.connect(node);
      prev = node;
    }
    // Tone.Panner trabaja en mono por defecto (channelCount 1) y plegaba a
    // mono lo que un chorus abre en estéreo. Con un efecto estéreo en la
    // cadena pasa a balance de dos canales; en el centro eso suena 3 dB más
    // que el paneo mono, y stereoTrim lo compensa
    const stereo = active.some(node => STEREO_EFFECTS.has(node.name));
    track.panner.channelCount = stereo ? 2 : 1;
    track.stereoTrim.gain.value = stereo ? Math.SQRT1_2 : 1;
    prev.connect(track.stereoTrim);
  }

  function disposeTrack(track) {
    try { track.synth.dispose(); } catch (e) { /* ignore */ }
    for (const node of track.chain) {
      try { node.dispose(); } catch (e) { /* ignore */ }
    }
    try { track.stereoTrim.dispose(); } catch (e) { /* ignore */ }
    try { track.panner.dispose(); } catch (e) { /* ignore */ }
    try { track.muteGain.dispose(); } catch (e) { /* ignore */ }
    try { track.channel.dispose(); } catch (e) { /* ignore */ }
    try { track.meter.dispose(); } catch (e) { /* ignore */ }
    try { track.revSend.dispose(); } catch (e) { /* ignore */ }
    try { track.delSend.dispose(); } catch (e) { /* ignore */ }
  }

  // Pistas de la pieza anterior: desecharlas en seco cortaría las colas de
  // release de las últimas notas (y las notas en vuelo si se regenera en plena
  // reproducción). Se desvanece el canal (los envíos, post-fader, lo siguen)
  // y se desechan al terminar
  const RETIRE_FADE = 4;
  // Un juego retirado que aún se desvanece cuando llega otro se apaga en esta
  // rampa corta: sin tope, regenerar seguido apilaba piezas enteras en el grafo
  const RETIRE_FLUSH = 0.08;
  let retiring = [];

  function retireTrack(track) {
    const now = Tone.now();
    // Ya muda (la coda del final la bajó a 0): se desecha en el acto, durante
    // el respiro, y no segundos después con la pieza siguiente sonando
    let silent = false;
    try { silent = track.channel.gain.getValueAtTime(now) < 1e-4; } catch (e) { /* ignore */ }
    if (silent) {
      disposeTrack(track);
      return;
    }
    try {
      track.channel.gain.cancelScheduledValues(now);
      track.channel.gain.rampTo(0, RETIRE_FADE, now);
    } catch (e) { /* ignore */ }
    const entry = { track };
    entry.timer = setTimeout(() => {
      retiring = retiring.filter(e => e !== entry);
      disposeTrack(track);
    }, (RETIRE_FADE + 0.5) * 1000);
    retiring.push(entry);
  }

  function flushRetiring() {
    const now = Tone.now();
    for (const entry of retiring) {
      clearTimeout(entry.timer);
      try {
        const gain = entry.track.channel.gain;
        gain.cancelScheduledValues(now);
        gain.setValueAtTime(gain.getValueAtTime(now), now);
        gain.linearRampToValueAtTime(0, now + RETIRE_FLUSH);
      } catch (e) { /* ignore */ }
      setTimeout(() => disposeTrack(entry.track), (RETIRE_FLUSH + 0.1) * 1000);
    }
    retiring = [];
  }

  // configs: [{ preset, volume, reverb, delay, pan }] — una instancia de sinte por pista
  // (instancias compartidas provocan errores de retrigger en sintes monofónicos)
  function setupTracks(configs) {
    ensureGraph();
    flushRetiring();
    for (const track of tracks) retireTrack(track);
    tracks = configs.map(cfg => {
      const channel = new Tone.Gain(cfg.volume);
      channel.connect(masterGain);
      const revSend = new Tone.Gain(cfg.reverb);
      revSend.connect(reverb);
      const delSend = new Tone.Gain(cfg.delay);
      delSend.connect(delay);
      // Envíos post-fader: cuelgan del canal, así que el volumen de la pista
      // escala también lo que manda a reverb y delay (fader a 0 = pista muda,
      // sin efecto suelto)
      channel.connect(revSend);
      channel.connect(delSend);
      // El StereoPannerNode sale siempre en dos canales aunque su entrada sea
      // mono (channelCount 1), así que un medidor estéreo tras el canal da L/R
      // reales sin Split propio
      const meter = makeMeter();
      channel.connect(meter);
      // Mute en nodo propio antes del fader: no pisa las rampas de
      // fadeOutTracks/restoreTrackLevels/retireTrack sobre channel.gain y,
      // como los envíos cuelgan del canal, calla también reverb y delay
      const muteGain = new Tone.Gain(1);
      muteGain.connect(channel);
      const panner = new Tone.Panner(cfg.pan || 0);
      panner.connect(muteGain);
      const stereoTrim = new Tone.Gain(1);
      stereoTrim.connect(panner);
      const { chain, bypass } = buildChain(cfg.preset);
      const track = {
        synth: makeSynth(cfg.preset),
        presetName: typeof cfg.preset === 'string' ? cfg.preset : cfg.preset.base,
        chain, bypass,
        panner, stereoTrim, muteGain, channel, revSend, delSend, meter,
        audible: true,
        // Niveles del usuario: fadeOutTracks baja el canal y
        // restoreTrackLevels vuelve a su nivel
        levels: { channel: cfg.volume, revSend: cfg.reverb, delSend: cfg.delay },
        faded: false
      };
      wireTrack(track);
      return track;
    });
  }

  function setTrackPreset(index, preset) {
    const track = tracks[index];
    if (!track) return;
    try { track.synth.dispose(); } catch (e) { /* ignore */ }
    track.synth = makeSynth(preset);
    track.presetName = typeof preset === 'string' ? preset : preset.base;
    // una definición completa reemplaza también la cadena; un nombre la conserva
    if (typeof preset === 'object' && preset.chain) setTrackChain(index, preset.chain);
    else wireTrack(track);
  }

  // Cambios parciales en vivo sobre el sinte de una pista (editor de sintes)
  function setTrackSynthParams(index, params) {
    const track = tracks[index];
    if (!track) return;
    const rest = { ...params };
    if (rest.volume !== undefined) {
      track.synth.volume.value = rest.volume;
      delete rest.volume;
    }
    if (Object.keys(rest).length) track.synth.set(rest);
  }

  function getTrackSynthParams(index) {
    const track = tracks[index];
    if (!track) return null;
    let params = {};
    try { params = track.synth.get(); } catch (e) { /* algunos sintes pueden fallar en get() */ }
    return { ...params, volume: track.synth.volume.value };
  }

  // Reemplaza la cadena de inserción completa (añadir/quitar/reordenar recrea
  // los nodos; los parámetros vienen en el spec, así que no se pierde estado)
  function setTrackChain(index, chainSpec) {
    const track = tracks[index];
    if (!track) return;
    for (const node of track.chain) {
      try { node.dispose(); } catch (e) { /* ignore */ }
    }
    Object.assign(track, buildInserts(chainSpec));
    wireTrack(track);
  }

  // Alterna el bypass de un insert sin recrear nodos. Solo toca el motor: quien
  // llama guarda `bypass` en el spec para que setTrackChain/setupTracks lo respeten
  function setInsertBypass(index, slot, on) {
    const track = tracks[index];
    if (!track || slot < 0 || slot >= track.chain.length) return;
    on = !!on;
    if (track.bypass[slot] === on) return;
    track.bypass[slot] = on;
    wireTrack(track);
  }

  // Mute/solo ya resueltos por App: una pista no audible calla en muteGain
  // (con sus envíos)
  function setTrackAudible(index, audible) {
    const track = tracks[index];
    if (!track) return;
    audible = !!audible;
    if (track.audible === audible) return;
    track.audible = audible;
    try { track.muteGain.gain.rampTo(audible ? 1 : 0, MUTE_RAMP); } catch (e) { /* ignore */ }
  }

  function setReturnLevel(aux, gain) {
    if (!returnState[aux]) return;
    returnState[aux].level = gain;
    applyReturn(aux);
  }

  function getReturnLevel(aux) {
    return returnState[aux] ? returnState[aux].level : null;
  }

  function setReturnMute(aux, muted) {
    if (!returnState[aux]) return;
    returnState[aux].muted = !!muted;
    applyReturn(aux);
  }

  function isReturnMuted(aux) {
    return !!(returnState[aux] && returnState[aux].muted);
  }

  // Lectura única de todos los medidores (dB, -Infinity en silencio), para
  // pedirla una vez por frame. Antes de crear el grafo todo es silencio
  function readMeter(meter) {
    if (!meter) return [-Infinity, -Infinity];
    try {
      const v = meter.getValue();
      return Array.isArray(v) ? v : [v, v];
    } catch (e) {
      return [-Infinity, -Infinity];
    }
  }

  function getMeters() {
    return {
      tracks: tracks.map(track => readMeter(track.meter)),
      returns: [0, 1].map(aux => readMeter(returns[aux] && returns[aux].meter)),
      master: readMeter(masterMeter),
      // dB (≤ 0) que recorta el compresor interno del limitador
      reduction: limiter ? limiter.reduction : 0
    };
  }

  function setTrackEffectParams(index, fxIndex, params) {
    const node = tracks[index] && tracks[index].chain[fxIndex];
    if (node) node.set(params);
  }

  // Durante la coda solo se guarda el nivel: aplicarlo cortaría el fundido
  function setTrackLevel(index, node, value) {
    const track = tracks[index];
    if (!track) return;
    track.levels[node] = value;
    // Durante la coda el canal está en rampa a 0: su nivel se repone al
    // reanudar. Los envíos no se desvanecen y se aplican en el acto
    if (!track.faded || node !== 'channel') track[node].gain.value = value;
  }

  function setTrackVolume(index, value) {
    setTrackLevel(index, 'channel', value);
  }

  function setTrackReverb(index, value) {
    setTrackLevel(index, 'revSend', value);
  }

  function setTrackDelay(index, value) {
    setTrackLevel(index, 'delSend', value);
  }

  // Coda del final de pieza: baja el canal de cada pista (los envíos,
  // post-fader, lo siguen sin atenuarse dos veces); los buses de reverb y
  // delay siguen y dejan su cola natural
  function fadeOutTracks(time, seconds) {
    for (const track of tracks) {
      track.faded = true;
      try {
        const gain = track.channel.gain;
        gain.cancelScheduledValues(time);
        gain.setValueAtTime(gain.getValueAtTime(time), time);
        gain.linearRampToValueAtTime(0, time + seconds);
      } catch (e) { /* ignore */ }
    }
  }

  function restoreTrackLevels(time) {
    const at = time === undefined ? Tone.now() : time;
    for (const track of tracks) {
      if (!track.faded) continue;
      track.faded = false;
      try {
        const gain = track.channel.gain;
        gain.cancelScheduledValues(at);
        gain.rampTo(track.levels.channel, 0.05, at);
      } catch (e) { /* ignore */ }
    }
  }

  function setTrackPan(index, value) {
    if (tracks[index]) tracks[index].panner.pan.value = value;
  }

  function setTempo(bpm) {
    Tone.getTransport().bpm.value = bpm;
    // Rampa corta: cambiar la línea de retardo de golpe produce un click
    if (delay) delay.delayTime.rampTo(Tone.Time(delayTime).toSeconds(), 0.1);
  }

  function setDelaySubdivision(index) {
    const sub = DELAY_SUBDIVISIONS[index];
    if (!sub) return;
    delayTime = sub.time;
    if (delay) delay.delayTime.rampTo(Tone.Time(delayTime).toSeconds(), 0.1);
  }

  function setDelayFeedback(value) {
    delayFeedback = value;
    if (delay) delay.feedback.rampTo(delayFeedback, 0.1);
  }

  // Cambiar el decay rehace la respuesta impulsional; el que llama debe espaciar
  // las llamadas (debounce), no es gratis como un gain
  function setReverbDecay(seconds) {
    if (seconds === reverbDecay) return;
    reverbDecay = seconds;
    if (reverb) updateImpulse();
  }

  function setMasterVolume(vol) {
    ensureGraph();
    // Rampa corta: saltos bruscos de ganancia producen zipper noise
    masterGain.gain.rampTo(vol, 0.05);
  }

  function setEnabled(value) {
    enabled = value;
  }

  function playNote(trackIndex, midi, time, durationSeconds, velocity) {
    if (!enabled) return;
    const track = tracks[trackIndex];
    if (!track) return;
    try {
      // kit de percusión: la nota elige la voz y cada voz trae su duración
      if (track.synth.hit) track.synth.hit(midi, time, velocity);
      else track.synth.triggerAttackRelease(Tone.Frequency(midi, 'midi'), durationSeconds, time, velocity);
    } catch (e) { /* nota descartada si el sinte no puede retriggerar */ }
  }

  function dispose() {
    for (const track of tracks) disposeTrack(track);
    tracks = [];
    for (const ret of returns) {
      ret.gain.dispose();
      ret.meter.dispose();
    }
    returns = [];
    for (const node of [reverb, delay, masterGain, limiter, masterMeter]) {
      if (node) node.dispose();
    }
    masterMeter = null;
    reverb = null;
    delay = null;
    masterGain = null;
    limiter = null;
  }

  return {
    init,
    isRunning,
    visualDelay,
    setupTracks,
    setTrackPreset,
    setTrackSynthParams,
    getTrackSynthParams,
    setTrackChain,
    setTrackEffectParams,
    setInsertBypass,
    setTrackAudible,
    setReturnLevel,
    getReturnLevel,
    setReturnMute,
    isReturnMuted,
    getMeters,
    setTrackVolume,
    fadeOutTracks,
    restoreTrackLevels,
    setTrackReverb,
    setTrackDelay,
    setTrackPan,
    setTempo,
    setDelaySubdivision,
    setDelayFeedback,
    setReverbDecay,
    setMasterVolume,
    setEnabled,
    playNote,
    dispose,
    // Motores (el «Sinte» del editor) y todo lo elegible por nombre (motores + voces)
    SYNTH_TYPES: Object.keys(PRESETS),
    PRESETS: Object.keys(PRESETS).concat(Object.keys(VOICES)),
    BASS_PRESETS,
    PAD_PRESETS,
    DRUM_KITS,
    presetDef,
    presetLabel,
    DELAY_SUBDIVISIONS,
    DEFAULT_DELAY_SUBDIVISION,
    DEFAULT_DELAY_FEEDBACK,
    DEFAULT_REVERB_DECAY,
    DEFAULT_MASTER_VOLUME
  };
})();
