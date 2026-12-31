const App = (() => {
  const state = {
    piece: null,
    // Ajustes por pista (persisten entre generaciones): preset elegido, volumen y envíos
    trackSettings: [],
    // Preset efectivo de cada pista en la pieza actual (resuelto cuando la elección es aleatoria)
    resolvedPresets: [],
    // Pista de acordes tenidos (Pad, piece.padTrack): sus ajustes y su preset
    // resuelto van aparte, porque su índice cambia con el número de pistas
    padSettings: null,
    padResolved: null,
    // Pista de percusión (Drums, piece.drumTrack): igual, ajustes y kit aparte
    drumSettings: null,
    drumResolved: null,
    // Vista activa de la grilla ('2d' | 'city' | 'tunnel' | 'terrain' | 'stars' | 'musicbox' | 'fifths' | 'pianola' | 'loom' | 'strings' | 'galaxy' | 'garden' | 'swarm' | 'mobius') y último paso del
    // cursor, para reponerlo al conmutar de vista en plena reproducción
    view: '2d',
    cursorStep: -1,
    // Arranque diferido de la siguiente pieza (respiro entre piezas)
    nextPieceTimer: null,
    // Mute y solo por índice de pista (el pad cuenta como una más): solo en
    // memoria, sobreviven a las generaciones pero no a recargar
    mute: new Set(),
    solo: new Set(),
    // Consola mezcladora a la vista en lugar de la visualización (no cambia
    // state.view: al salir vuelve la vista que hubiera)
    mixer: false
  };

  // ---- Despacho de visualización: todas las llamadas van a la vista activa.
  // Visualizer3D es un módulo ESM cargado desde CDN; si no llegó a cargar
  // (sin conexión), la app sigue solo con la vista 2D

  function viz() {
    return state.view !== '2d' && window.Visualizer3D ? window.Visualizer3D : Visualizer;
  }

  // Con la consola a la vista no se pinta nada: al salir, vizRefresh rehace
  // la pieza y repone el cursor
  function vizRender() {
    if (state.piece && !state.mixer) viz().renderPiece(state.piece);
  }

  // Re-render de la pieza actual conservando el cursor: renderPiece lo borra
  // y en pausa no llegaría otro paso que lo repusiera
  function vizRefresh() {
    vizRender();
    if (state.cursorStep >= 0) vizCursor(state.cursorStep);
  }

  function vizCursor(step) {
    if (state.mixer || !state.piece) return;
    if (step >= 0) viz().setCursor(step);
    else viz().clearCursor();
  }

  function setView(view) {
    const select = document.getElementById('select-view');
    if (view !== '2d' && !window.Visualizer3D) {
      select.value = '2d';
      select.disabled = true;
      select.title = 'THREE.js no se pudo cargar (¿sin conexión?)';
      return;
    }
    state.view = view;
    select.value = view;
    const is3d = view !== '2d';
    showVizContainers();
    if (window.Visualizer3D) {
      if (is3d) {
        Visualizer3D.init('viz3d-container');
        Visualizer3D.setMode(view);
      }
      Visualizer3D.setActive(is3d);
    }
    vizRefresh();
    scheduleSave();
  }

  function showVizContainers() {
    const is3d = state.view !== '2d';
    document.getElementById('grid-container').classList.toggle('hidden', is3d || state.mixer);
    document.getElementById('viz3d-container').classList.toggle('hidden', !is3d || state.mixer);
  }

  // Consola ↔ visualización. La vista 3D se pausa de verdad (sin rAF) y el
  // piano roll deja de recibir el cursor; al volver se repinta todo. Con el
  // kiosco activo no se abre: su interfaz se oculta y la consola quedaría
  // a la vista sin forma de salir
  function setMixer(on) {
    on = !!on && !kioskOn();
    if (state.mixer === on) return;
    state.mixer = on;
    document.getElementById('btn-mixer').setAttribute('aria-pressed', String(on));
    showVizContainers();
    if (window.Visualizer3D) Visualizer3D.setPaused(on);
    Mixer.setVisible(on);
    if (!on) vizRefresh();
    scheduleSave();
  }

  // edited: definición { base, params, chain } del editor de sintes; tiene
  // prioridad sobre preset al configurar el motor y persiste entre generaciones
  const DEFAULT_TRACK_SETTINGS = { preset: 'random', volume: 0.8, reverb: 0.2, delay: 0, pan: 0, panTouched: false, edited: null };
  // El pad va más bajo y más húmedo: es fondo, no primer plano. Un acorde de
  // tres voces suena ~5 dB más que una nota y el balance estéreo de su
  // chorus otros ~2: 0.35 (−7 dB frente a 0.8) lo deja por debajo de las
  // melodías
  const DEFAULT_PAD_SETTINGS = { ...DEFAULT_TRACK_SETTINGS, volume: 0.35, reverb: 0.4, midiChannel: 9 };
  state.padSettings = { ...DEFAULT_PAD_SETTINGS };
  // Probabilidad de pista de acordes con «Acordes tenidos: Aleatoria»
  const PAD_CHANCE = 0.6;
  // La percusión va seca y al centro, por el canal MIDI 10 (General MIDI)
  const DEFAULT_DRUM_SETTINGS = { ...DEFAULT_TRACK_SETTINGS, volume: 0.6, reverb: 0.06, midiChannel: 10 };
  state.drumSettings = { ...DEFAULT_DRUM_SETTINGS };
  // Probabilidad de pista de percusión con «Percusión: Aleatoria»
  const DRUMS_CHANCE = 0.5;

  // ---- Parámetros de los buses de reverb y delay (los edita la consola) ----
  // Rango y paso de cada uno: los del antiguo diálogo Efectos, para que el
  // bloque fx guardado conserve el mismo formato
  const BUS_RANGES = {
    delaydiv: { min: 0, max: AudioEngine.DELAY_SUBDIVISIONS.length - 1, step: 1, def: AudioEngine.DEFAULT_DELAY_SUBDIVISION },
    feedback: { min: 0, max: 0.9, step: 0.01, def: AudioEngine.DEFAULT_DELAY_FEEDBACK },
    revdecay: { min: 0.5, max: 12, step: 0.1, def: AudioEngine.DEFAULT_REVERB_DECAY }
  };
  state.bus = Object.fromEntries(Object.keys(BUS_RANGES).map(name => [name, BUS_RANGES[name].def]));
  let revDecayTimer = null;

  function applyBus(name) {
    const value = state.bus[name];
    if (name === 'delaydiv') AudioEngine.setDelaySubdivision(value);
    else if (name === 'feedback') AudioEngine.setDelayFeedback(value);
    else {
      // Debounce: cada cambio re-renderiza la impulsional del reverb (costoso)
      clearTimeout(revDecayTimer);
      revDecayTimer = setTimeout(() => AudioEngine.setReverbDecay(value), 150);
    }
  }

  // Ajusta al rango y al paso (sin restos de coma flotante en lo guardado)
  function setBus(name, value) {
    const r = BUS_RANGES[name];
    const decimals = String(r.step).split('.')[1] || '';
    const v = Number((Math.round(Math.min(r.max, Math.max(r.min, value)) / r.step) * r.step).toFixed(decimals.length));
    if (v === state.bus[name]) return;
    state.bus[name] = v;
    applyBus(name);
    Mixer.syncBus();
    scheduleSave();
  }

  // ---- Persistencia de ajustes (localStorage) ----
  // Todo cambio de la UI (topbar, diálogos, consola y editor de sintes)
  // se guarda con debounce y se restaura al cargar la página. Los presets de
  // usuario del editor viven aparte en binario.userPresets

  const LS_SETTINGS_KEY = 'binario.settings';
  let saveTimer = null;

  function loadSettings() {
    try {
      const data = JSON.parse(localStorage.getItem(LS_SETTINGS_KEY));
      return data && data.v === 1 ? data : null;
    } catch (e) {
      return null;
    }
  }

  function collectSettings() {
    return {
      v: 1,
      ui: getUIState(),
      midiClock: document.getElementById('checkbox-midi-clock').checked,
      // mismas cadenas que guardaban los sliders del antiguo diálogo Efectos
      fx: {
        delaydiv: String(state.bus.delaydiv),
        feedback: String(state.bus.feedback),
        master: document.getElementById('slider-master').value,
        revdecay: String(state.bus.revdecay)
      },
      // nivel de los retornos de la consola (el mute no se guarda)
      returns: [AudioEngine.getReturnLevel(0), AudioEngine.getReturnLevel(1)],
      trackSettings: state.trackSettings,
      resolvedPresets: state.resolvedPresets,
      padSettings: state.padSettings,
      padResolved: state.padResolved,
      drumSettings: state.drumSettings,
      drumResolved: state.drumResolved
    };
  }

  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        localStorage.setItem(LS_SETTINGS_KEY, JSON.stringify(collectSettings()));
      } catch (e) {
        // almacenamiento lleno o bloqueado: la app sigue, solo sin persistir
      }
    }, 250);
  }

  // Escribe el valor y dispara el evento del control para reutilizar sus
  // manejadores (labels, AudioEngine, retune…). En selects, si la opción
  // guardada ya no existe se queda el valor por defecto sin disparar nada
  function setControl(id, value, eventType) {
    const el = document.getElementById(id);
    if (!el || value === undefined || value === null) return;
    if (el.type === 'checkbox') {
      el.checked = value === true;
    } else {
      el.value = String(value);
      if (el.tagName === 'SELECT' && el.value !== String(value)) return;
    }
    el.dispatchEvent(new Event(eventType, { bubbles: true }));
  }

  // Primera visita (nada guardado): se restauran estos ajustes, copiados del
  // binario.settings del autor en la página publicada. Mismo formato que
  // collectSettings
  const FIRST_VISIT_SETTINGS = {
    v: 1,
    ui: {
      tempo: 96, numTracks: 6, duration: 8, preset: 'random', scale: 'random', contours: [],
      key: 'random', formChoice: 'random', melody: 'thematic', modulation: 'real', pad: 'random', drums: 'random', autogen: true, autorestart: true, kiosk: false,
      view: 'mobius',
      tracksRandom: true, tracksRange: [4, 7],
      durationRandom: true, durationRange: [2, 4],
      tempoRandom: true, tempoRange: [55, 101]
    },
    midiClock: true,
    fx: { delaydiv: '8', feedback: '0.67', master: '0.88', revdecay: '8.3' },
    trackSettings: [
      { preset: 'random', volume: 0.46, reverb: 0.2, delay: 0.39, pan: -0.85, panTouched: false, midiChannel: 1,
        edited: { base: 'Synth',
          params: { oscillator: { type: 'triangle' }, detune: 0, portamento: 0.0515,
            envelope: { attack: 0.01, decay: 0.1, sustain: 0.5, release: 0.2 }, volume: -3 },
          chain: [{ type: 'Vibrato', params: { frequency: 5, depth: 0.15, wet: 1 } }] } },
      { preset: 'random', volume: 0.46, reverb: 0.2, delay: 0.36, pan: -0.65, panTouched: true, midiChannel: 2,
        edited: { base: 'Synth',
          params: { oscillator: { type: 'sine' }, detune: 0, portamento: 0,
            envelope: { attack: 0.01, decay: 0.1, sustain: 0.5, release: 0.2 }, volume: -3 },
          chain: [{ type: 'Chorus', params: { frequency: 0.6082373350348491, delayTime: 6.035, depth: 0.603, wet: 0.838 } }] } },
      { preset: 'random', volume: 0.39, reverb: 0.2, delay: 0.33, pan: -0.2833333333333333, panTouched: false, midiChannel: 3,
        edited: { base: 'AMSynth',
          params: { oscillator: { type: 'triangle' }, harmonicity: 2, modulation: { type: 'sine' }, portamento: 0,
            envelope: { attack: 0.01, decay: 0.1, sustain: 0.5, release: 0.2 }, volume: 13 },
          chain: [{ type: 'Chorus', params: { frequency: 0.4265036829003016, delayTime: 6.452999999999999, depth: 0.61, wet: 0.5 } }] } },
      { preset: 'random', volume: 0.51, reverb: 0.2, delay: 0.3, pan: 0, panTouched: false, midiChannel: 4,
        edited: { base: 'Synth',
          params: { oscillator: { type: 'sawtooth' }, detune: 0, portamento: 0,
            envelope: { attack: 0.01, decay: 0.1, sustain: 0.5, release: 0.2 }, volume: -7.661999999999999 },
          chain: [
            { type: 'Chorus', params: { frequency: 0.43978905368451704, delayTime: 5.617, depth: 0.746, wet: 0.265 } },
            { type: 'Vibrato', params: { frequency: 1.301408347591638, depth: 0.196, wet: 0.506 } },
            { type: 'Filter', params: { type: 'lowpass', frequency: 1225.5942475114457, Q: 0.7307509177405034 } }
          ] } },
      { preset: 'random', volume: 0.53, reverb: 0.2, delay: 0.26, pan: 0.2833333333333333, panTouched: false, midiChannel: 5,
        edited: { base: 'MonoSynth',
          params: { oscillator: { type: 'triangle' }, detune: 0, portamento: 0,
            envelope: { attack: 0.01, decay: 0.1, sustain: 0.5, release: 0.2 },
            filter: { type: 'lowpass', Q: 1 },
            filterEnvelope: { baseFrequency: 200, octaves: 3, attack: 0.01, decay: 0.1, sustain: 0.5, release: 0.2 },
            volume: 0 },
          chain: [{ type: 'AutoFilter', params: { frequency: 0.1893918717037648, baseFrequency: 200, octaves: 5.472, depth: 0.846, wet: 1 } }] } },
      { preset: 'random', volume: 0.53, reverb: 0.2, delay: 0.28, pan: 0.5666666666666668, panTouched: false, midiChannel: 6,
        edited: { base: 'Synth',
          params: { oscillator: { type: 'triangle' }, detune: 0, portamento: 0.045,
            envelope: { attack: 0.01, decay: 0.1, sustain: 0.5, release: 0.2 }, volume: -3 },
          chain: [{ type: 'Vibrato', params: { frequency: 1.2135255953180166, depth: 0.257, wet: 1 } }] } },
      { preset: 'random', volume: 0.54, reverb: 0.2, delay: 0, pan: 0.85, panTouched: false, midiChannel: 7, edited: null }
    ],
    resolvedPresets: ['Synth', 'Synth', 'FMSynth', 'MonoSynth', 'Synth', 'SynthPair', 'FMSynth']
  };

  function restoreSettings(saved) {
    const ui = saved.ui || {};
    setControl('slider-tempo', ui.tempo, 'input');
    setControl('slider-tracks', ui.numTracks, 'input');
    setControl('slider-duration', ui.duration, 'input');
    // Rangos de azar: cada tapa empuja a la otra, así que restaurarlas en
    // cualquier orden deja el par guardado tal cual
    for (const name of RANDOM_RANGES) {
      const range = ui[`${name}Range`];
      if (Array.isArray(range)) {
        setControl(`slider-${name}-min`, range[0], 'input');
        setControl(`slider-${name}-max`, range[1], 'input');
      }
      setControl(`checkbox-${name}-random`, ui[`${name}Random`], 'change');
    }
    setControl('select-preset', ui.preset, 'change');
    setControl('select-scale', ui.scale, 'change');
    setControl('select-key', ui.key, 'change');
    setControl('select-form', ui.formChoice, 'change');
    // Ajustes guardados antes del selector no lo traen: queda «Temática» (HTML)
    if (ui.melody) setControl('select-melody', ui.melody, 'change');
    // Ajustes guardados antes del selector no lo traen: queda «Real» (HTML)
    setControl('select-modulation', ui.modulation, 'change');
    // Ajustes guardados antes del selector no lo traen: queda «Aleatoria» (HTML)
    if (ui.pad) setControl('select-pad', ui.pad, 'change');
    if (ui.drums) setControl('select-drums', ui.drums, 'change');
    setControl('checkbox-autogen', ui.autogen, 'change');
    setControl('checkbox-autorestart', ui.autorestart, 'change');
    setControl('checkbox-kiosk', ui.kiosk, 'change');
    // Ni el puerto MIDI ni la casilla Audio se restauran: el puerto se elige
    // en cada carga (recargar con un puerto abierto, p. ej. loopMIDI, llega a
    // colgar Chrome entero en Windows) y, sin puerto, el audio web va siempre
    // encendido — restaurarlo apagado dejaba la pieza muda
    // Ajustes guardados antes del reloj MIDI no lo traen: queda el valor por defecto (activo)
    if (typeof saved.midiClock === 'boolean') setControl('checkbox-midi-clock', saved.midiClock, 'change');
    // compat: sesiones guardadas antes del selector de vista usaban viz3d bool
    const savedView = ui.view || (ui.viz3d ? 'city' : '2d');
    if (savedView !== '2d') setView(savedView);
    const fx = saved.fx || {};
    for (const name of Object.keys(BUS_RANGES)) {
      const value = parseFloat(fx[name]);
      if (isFinite(value)) setBus(name, value);
    }
    setControl('slider-master', fx.master, 'input');
    if (Array.isArray(saved.returns)) {
      saved.returns.forEach((level, aux) => {
        if (typeof level === 'number' && isFinite(level)) AudioEngine.setReturnLevel(aux, level);
      });
    }
    // En kiosco se arranca siempre en la visualización
    if (ui.mixer && !ui.kiosk) setMixer(true);

    // Contornos: se marcan los guardados que sigan existiendo
    if (Array.isArray(ui.contours)) {
      document.querySelectorAll('#contour-ms-list input').forEach(cb => {
        cb.checked = ui.contours.includes(cb.value);
      });
      updateContourLabel();
    }

    // Ajustes por pista, fusionados con los defaults por si el esquema creció;
    // elecciones que apunten a presets de usuario borrados vuelven a aleatorio
    if (Array.isArray(saved.trackSettings)) {
      const valid = new Set(SynthEditor.getUserPresetNames().map(n => SynthEditor.USER_PREFIX + n));
      state.trackSettings = saved.trackSettings.map((s, i) => {
        const merged = { ...DEFAULT_TRACK_SETTINGS, midiChannel: (i % 16) + 1, ...s };
        if (merged.preset.startsWith(SynthEditor.USER_PREFIX) && !valid.has(merged.preset)) {
          merged.preset = 'random';
        }
        return merged;
      });
      state.resolvedPresets = (Array.isArray(saved.resolvedPresets) ? saved.resolvedPresets : [])
        .map(p => (p && p.startsWith(SynthEditor.USER_PREFIX) && !valid.has(p) ? null : p));
    }
    if (saved.padSettings) {
      const valid = new Set(SynthEditor.getUserPresetNames().map(n => SynthEditor.USER_PREFIX + n));
      state.padSettings = { ...DEFAULT_PAD_SETTINGS, ...saved.padSettings };
      if (state.padSettings.preset.startsWith(SynthEditor.USER_PREFIX) && !valid.has(state.padSettings.preset)) {
        state.padSettings.preset = 'random';
      }
      const r = saved.padResolved;
      state.padResolved = r && !(r.startsWith(SynthEditor.USER_PREFIX) && !valid.has(r)) ? r : null;
    }
    // La percusión solo admite kits (AudioEngine.DRUM_KITS)
    if (saved.drumSettings) {
      const kits = AudioEngine.DRUM_KITS;
      state.drumSettings = { ...DEFAULT_DRUM_SETTINGS, ...saved.drumSettings };
      if (!kits.includes(state.drumSettings.preset)) state.drumSettings.preset = 'random';
      if (state.drumSettings.edited && !kits.includes(state.drumSettings.edited.base)) state.drumSettings.edited = null;
      state.drumResolved = kits.includes(saved.drumResolved) ? saved.drumResolved : null;
    }
  }

  function escapeHtml(s) {
    return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function setupMidi() {
    const select = document.getElementById('select-midi-out');
    const audioCheckbox = document.getElementById('checkbox-audio');
    audioCheckbox.addEventListener('change', () => AudioEngine.setEnabled(audioCheckbox.checked));
    const clockCheckbox = document.getElementById('checkbox-midi-clock');
    clockCheckbox.addEventListener('change', () => MidiEngine.setClockEnabled(clockCheckbox.checked));
    // Elegir un puerto MIDI apaga el audio web (el VST toma el relevo) y
    // quitarlo lo vuelve a encender; el usuario puede re-marcarlo para doblar
    const setAudio = on => {
      if (audioCheckbox.checked === on) return;
      audioCheckbox.checked = on;
      audioCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
    };

    if (!MidiEngine.isSupported()) {
      select.disabled = true;
      clockCheckbox.disabled = true;
      select.options[0].textContent = '(no soportado)';
      return;
    }

    const refreshOutputs = () => {
      const outputs = MidiEngine.getOutputs();
      const current = select.value;
      select.innerHTML = '';
      const none = document.createElement('option');
      none.value = '';
      none.textContent = '(sin salida)';
      select.appendChild(none);
      for (const out of outputs) {
        const option = document.createElement('option');
        option.value = out.id;
        option.textContent = out.name;
        select.appendChild(option);
      }
      // conserva la selección si el puerto sigue conectado
      if (current && outputs.some(o => o.id === current)) {
        select.value = current;
      } else {
        // el puerto activo se desconectó: sin él la música quedaría muda
        if (current) {
          MidiEngine.selectOutput(null);
          setAudio(true);
        }
        select.value = '';
      }
    };

    MidiEngine.setOnDevicesChanged(refreshOutputs);
    MidiEngine.init().then(access => {
      if (!access) {
        select.disabled = true;
        select.options[0].textContent = '(sin permiso)';
        return;
      }
      refreshOutputs();
    });

    select.addEventListener('change', () => {
      MidiEngine.selectOutput(select.value || null);
      setAudio(!select.value);
    });
  }

  // Reparte las pistas por el espectro estéreo: T1 a la izquierda, la última a la derecha
  // Reparto estéreo estándar: la pista grave (registro −1 de la pieza) al
  // centro y las demás abiertas de izquierda a derecha en orden de pista
  // y el pad y la percusión (centered: sus índices) también al centro
  function spreadPan(trackIndex, registers, centered = []) {
    if (registers[trackIndex] < 0 || centered.includes(trackIndex)) return 0;
    const others = registers.map((r, t) => t).filter(t => registers[t] >= 0 && !centered.includes(t));
    if (others.length <= 1) return 0;
    const maxSpread = 0.85;
    return -maxSpread + (2 * maxSpread * others.indexOf(trackIndex)) / (others.length - 1);
  }

  // Parámetros que pueden sortearse en cada generación dentro de un rango
  // (interruptor «azar» del diálogo Generación)
  const RANDOM_RANGES = ['tracks', 'duration', 'tempo'];

  function readRange(name) {
    return [`slider-${name}-min`, `slider-${name}-max`].map(id => parseInt(document.getElementById(id).value));
  }

  function getUIState() {
    const ui = {
      tempo: parseInt(document.getElementById('slider-tempo').value),
      numTracks: parseInt(document.getElementById('slider-tracks').value),
      duration: parseInt(document.getElementById('slider-duration').value),
      preset: document.getElementById('select-preset').value,
      scale: document.getElementById('select-scale').value,
      contours: getSelectedContours(),
      // 'random' o semitonos 0-11; se resuelve al generar (Generator.resolveKey)
      key: (v => (v === 'random' ? v : parseInt(v)))(document.getElementById('select-key').value),
      formChoice: document.getElementById('select-form').value,
      // 'thematic' o 'free' (Generator.MELODIES); rige desde la próxima generación
      melody: document.getElementById('select-melody').value,
      // 'real', 'soft', 'none' (Generator.MODULATIONS) o 'random'; rige desde la
      // próxima generación
      modulation: document.getElementById('select-modulation').value,
      // pista de acordes tenidos: 'on', 'off' o 'random' (PAD_CHANCE)
      pad: document.getElementById('select-pad').value,
      // pista de percusión: 'on', 'off' o 'random' (DRUMS_CHANCE)
      drums: document.getElementById('select-drums').value,
      autogen: document.getElementById('checkbox-autogen').checked,
      autorestart: document.getElementById('checkbox-autorestart').checked,
      kiosk: document.getElementById('checkbox-kiosk').checked,
      view: state.view,
      mixer: state.mixer
    };
    for (const name of RANDOM_RANGES) {
      ui[`${name}Random`] = document.getElementById(`checkbox-${name}-random`).checked;
      ui[`${name}Range`] = readRange(name);
    }
    return ui;
  }

  const randomInt = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
  const rangeText = ([min, max], unit = '') => (min === max ? String(min) : `${min}–${max}`) + unit;

  function updateLabels() {
    const ui = getUIState();
    document.getElementById('val-tempo').textContent = ui.tempo;
    document.getElementById('val-tracks').textContent = ui.tracksRandom ? rangeText(ui.tracksRange) : ui.numTracks;
    document.getElementById('val-duration').textContent = ui.durationRandom ? rangeText(ui.durationRange, ' min') : `${ui.duration} min`;
    document.getElementById('val-tempo-range').textContent = rangeText(ui.tempoRange);
  }

  // Rango doble (dos sliders superpuestos): cada tapa empuja a la otra en vez
  // de cruzarla, y el contenedor pinta el tramo entre ambas
  function setupRangePair(name) {
    const lo = document.getElementById(`slider-${name}-min`);
    const hi = document.getElementById(`slider-${name}-max`);
    const box = lo.parentElement;
    const sync = () => {
      const min = parseFloat(lo.min);
      const span = parseFloat(lo.max) - min || 1;
      box.style.setProperty('--from', `${(100 * (lo.value - min)) / span}%`);
      box.style.setProperty('--to', `${(100 * (hi.value - min)) / span}%`);
      // con las dos tapas juntas en el tope solo se podría arrastrar la de
      // arriba hacia la izquierda: ahí la del mínimo pasa por encima
      lo.style.zIndex = parseFloat(lo.value) >= parseFloat(lo.max) ? '2' : '';
      updateLabels();
    };
    lo.addEventListener('input', () => {
      if (parseFloat(lo.value) > parseFloat(hi.value)) hi.value = lo.value;
      sync();
    });
    hi.addEventListener('input', () => {
      if (parseFloat(hi.value) < parseFloat(lo.value)) lo.value = hi.value;
      sync();
    });
    sync();

    const toggle = document.getElementById(`checkbox-${name}-random`);
    const applyToggle = () => {
      toggle.closest('.dialog-row').classList.toggle('is-random', toggle.checked);
      updateLabels();
    };
    toggle.addEventListener('change', applyToggle);
    applyToggle();
  }

  function getSelectedContours() {
    const checks = document.querySelectorAll('#contour-ms-list input:checked');
    return Array.from(checks).map(cb => cb.value);
  }

  function updateContourLabel() {
    const btn = document.getElementById('contour-ms-btn');
    const selected = getSelectedContours();
    if (selected.length === 0) btn.textContent = '(Al azar)';
    else if (selected.length === 1) btn.textContent = selected[0].charAt(0).toUpperCase() + selected[0].slice(1);
    else btn.textContent = `${selected.length} contornos`;
  }

  function setupContourMultiselect() {
    const btn = document.getElementById('contour-ms-btn');
    const list = document.getElementById('contour-ms-list');
    Generator.CONTOUR_NAMES.forEach(name => {
      const item = document.createElement('label');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.value = name;
      checkbox.addEventListener('change', updateContourLabel);
      item.appendChild(checkbox);
      item.appendChild(document.createTextNode(name.charAt(0).toUpperCase() + name.slice(1)));
      list.appendChild(item);
    });
    btn.addEventListener('click', event => {
      event.stopPropagation();
      list.classList.toggle('hidden');
    });
    list.addEventListener('click', event => event.stopPropagation());
    document.addEventListener('click', () => list.classList.add('hidden'));
  }

  // Los diálogos usan la Popover API (cierre por clic fuera / Esc lo da el
  // navegador); aquí solo se colocan bajo su botón y se marca el botón activo
  function setupDialogs() {
    document.querySelectorAll('.dialog').forEach(dialog => {
      const btn = document.querySelector(`#topbar [popovertarget="${dialog.id}"]`);
      dialog.addEventListener('toggle', event => {
        const open = event.newState === 'open';
        btn.classList.toggle('dialog-open', open);
        if (!open) return;
        const rect = btn.getBoundingClientRect();
        dialog.style.top = `${rect.bottom + 6}px`;
        dialog.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - dialog.offsetWidth - 8))}px`;
      });
    });
    // La guía es un modal centrado; solo su apartado «En esta pieza» depende
    // de la pieza, y se rehace en cada apertura
    const guide = document.getElementById('dlg-guide');
    const guideBtn = document.querySelector('#topbar [popovertarget="dlg-guide"]');
    guide.addEventListener('toggle', event => {
      const open = event.newState === 'open';
      guideBtn.classList.toggle('dialog-open', open);
      if (open) renderGuidePiece();
    });
    // los enlaces del índice desplazan el texto sin tocar el hash de la URL
    guide.querySelector('.guide-toc').addEventListener('click', event => {
      const link = event.target.closest('a');
      if (!link) return;
      event.preventDefault();
      const target = guide.querySelector(link.getAttribute('href'));
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }

  function setupUI(saved) {
    setupDialogs();
    setupContourMultiselect();
    setupMidi();

    const sliderTempo = document.getElementById('slider-tempo');

    sliderTempo.addEventListener('input', () => {
      updateLabels();
      AudioEngine.setTempo(parseInt(sliderTempo.value));
      // la duración en segundos depende del tempo
      lastShownSecond = -1;
      updatePosition(Composer.getIsPlaying() || state.cursorStep >= 0 ? state.cursorStep : -1);
    });

    for (const name of Object.keys(BUS_RANGES)) applyBus(name);

    const sliderMaster = document.getElementById('slider-master');
    sliderMaster.value = AudioEngine.DEFAULT_MASTER_VOLUME;
    sliderMaster.addEventListener('input', () => {
      const value = parseFloat(sliderMaster.value);
      document.getElementById('val-master').textContent = value.toFixed(2);
      AudioEngine.setMasterVolume(value);
      Mixer.syncBus();
    });

    document.getElementById('slider-tracks').addEventListener('input', updateLabels);
    document.getElementById('slider-duration').addEventListener('input', updateLabels);
    RANDOM_RANGES.forEach(setupRangePair);

    document.getElementById('btn-generate').addEventListener('click', generate);
    document.getElementById('btn-play').addEventListener('click', togglePlay);
    document.getElementById('btn-stop').addEventListener('click', stop);
    document.getElementById('select-view').addEventListener('change', e => setView(e.target.value));
    document.getElementById('btn-mixer').addEventListener('click', () => setMixer(!state.mixer));

    // Tonalidad y escala se aplican en vivo sobre la pieza actual. Elegir
    // "Aleatoria" no toca la pieza en curso: el sorteo ocurre al generar
    const retuneCurrent = () => {
      if (!state.piece) return;
      const ui = getUIState();
      const scale = ui.scale === 'random' ? state.piece.scale : ui.scale;
      const key = ui.key === 'random' ? state.piece.key : ui.key;
      if (scale === state.piece.scale && key === state.piece.key) return;
      Composer.retune(scale, key);
      updateRandomTonalityLabels();
      renderPieceBar();
      vizRefresh();
    };
    document.getElementById('select-key').addEventListener('change', retuneCurrent);
    document.getElementById('select-scale').addEventListener('change', retuneCurrent);

    // La vista 3D se redimensiona sola (ResizeObserver); el canvas 2D no.
    // Debounce: cada re-render recrea el offscreen y redibuja la pieza entera
    let resizeTimer = null;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (state.view === '2d') vizRefresh();
      }, 120);
    });
  }

  function ensureTrackSettings(numTracks) {
    while (state.trackSettings.length < numTracks) {
      // Canal MIDI por defecto escalonado: T1→1, T2→2… (máx. 8 pistas)
      const midiChannel = (state.trackSettings.length % 16) + 1;
      state.trackSettings.push({ ...DEFAULT_TRACK_SETTINGS, midiChannel });
    }
  }

  // Prioridad: elección por pista > preset global del topbar > aleatorio.
  // El sinte sorteado se conserva entre regeneraciones; solo se re-sortea si el
  // usuario vuelve a elegir "Aleatorio" en la consola, o si a la pista le toca
  // el registro grave y lo sorteado no es de AudioEngine.BASS_PRESETS
  function resolvePreset(trackIndex, ui) {
    // La percusión solo toca kits: ni el preset global ni los sintes le aplican
    if (isDrumTrack(trackIndex)) {
      const drums = state.drumSettings;
      if (drums.preset !== 'random') return drums.preset;
      const kept = state.drumResolved;
      return AudioEngine.DRUM_KITS.includes(kept) ? kept : Generator.pickRandom(AudioEngine.DRUM_KITS);
    }
    // El pad necesita un sinte polifónico: el preset global no le aplica y,
    // en aleatorio, sortea entre AudioEngine.PAD_PRESETS
    if (isPadTrack(trackIndex)) {
      const pad = state.padSettings;
      if (pad.preset !== 'random') return pad.preset;
      const kept = state.padResolved;
      return AudioEngine.PAD_PRESETS.includes(kept) ? kept : Generator.pickRandom(AudioEngine.PAD_PRESETS);
    }
    const settings = state.trackSettings[trackIndex];
    if (settings.preset !== 'random') return settings.preset;
    if (ui.preset !== 'random') return ui.preset;
    const kept = state.resolvedPresets[trackIndex];
    if (isBassTrack(trackIndex)) {
      return AudioEngine.BASS_PRESETS.includes(kept) ? kept : Generator.pickRandom(AudioEngine.BASS_PRESETS);
    }
    return kept || Generator.pickRandom(AudioEngine.PRESETS);
  }

  function isPadTrack(trackIndex) {
    return !!state.piece && state.piece.padTrack === trackIndex;
  }
  function isDrumTrack(trackIndex) {
    return !!state.piece && state.piece.drumTrack === trackIndex;
  }
  function settingsOf(trackIndex) {
    if (isDrumTrack(trackIndex)) return state.drumSettings;
    return isPadTrack(trackIndex) ? state.padSettings : state.trackSettings[trackIndex];
  }
  function resolvedOf(trackIndex) {
    if (isDrumTrack(trackIndex)) return state.drumResolved;
    return isPadTrack(trackIndex) ? state.padResolved : state.resolvedPresets[trackIndex];
  }
  function setResolved(trackIndex, name) {
    if (isDrumTrack(trackIndex)) state.drumResolved = name;
    else if (isPadTrack(trackIndex)) state.padResolved = name;
    else state.resolvedPresets[trackIndex] = name;
  }
  function randomPresetFor(trackIndex) {
    if (isDrumTrack(trackIndex)) return Generator.pickRandom(AudioEngine.DRUM_KITS);
    if (isPadTrack(trackIndex)) return Generator.pickRandom(AudioEngine.PAD_PRESETS);
    return Generator.pickRandom(isBassTrack(trackIndex) ? AudioEngine.BASS_PRESETS : AudioEngine.PRESETS);
  }

  function isBassTrack(trackIndex) {
    const regs = state.piece && state.piece.trackRegisters;
    return !!regs && regs[trackIndex] < 0;
  }

  // Forma que entiende AudioEngine: definición editada > preset de usuario > nombre de fábrica
  function toEnginePreset(trackIndex, name) {
    const settings = settingsOf(trackIndex);
    if (settings.edited) return settings.edited;
    if (name.startsWith(SynthEditor.USER_PREFIX)) return SynthEditor.getUserPreset(name) || name;
    return name;
  }

  function displayName(name) {
    return name.startsWith(SynthEditor.USER_PREFIX)
      ? `★ ${name.slice(SynthEditor.USER_PREFIX.length)}`
      : AudioEngine.presetLabel(name);
  }

  function currentNumTracks() {
    return state.piece ? state.piece.numTracks : getUIState().numTracks;
  }

  function generate() {
    if (Composer.getIsPlaying()) stop();

    const ui = getUIState();
    // Parámetros con «azar»: se sortean aquí, una vez por pieza. El tempo
    // sorteado se escribe en el slider de la barra superior, así que el
    // usuario lo ve y puede seguir cambiándolo en vivo (invariante 8)
    const numTracks = ui.tracksRandom ? randomInt(...ui.tracksRange) : ui.numTracks;
    const minutes = ui.durationRandom ? randomInt(...ui.durationRange) : ui.duration;
    const bpm = ui.tempoRandom ? randomInt(...ui.tempoRange) : ui.tempo;
    if (ui.tempoRandom) setControl('slider-tempo', bpm, 'input');
    else AudioEngine.setTempo(bpm);
    ensureTrackSettings(numTracks);

    const formStr = Generator.generateForm(ui.formChoice);
    const formParts = Generator.parseForm(formStr);

    // Duración objetivo -> largo de célula y repeticiones por letra. Un paso es
    // una semicorchea: a ♩=bpm suenan bpm*4 pasos por minuto. Si luego se mueve
    // el tempo en vivo, la duración en minutos cambia con él
    const plan = Composer.planDuration(formParts, minutes * bpm * 4);
    const cellLength = plan.cellLength;

    const motherCell = Generator.generateMotherCell(cellLength, ui.contours, ui.melody);
    // al menos tantas variaciones como pistas para que nunca falte material distinto
    const motifs = Generator.generateMotifs(motherCell, Math.max(4, numTracks), ui.contours);

    // Se compone antes de configurar el audio: el registro de cada pista
    // (piece.trackRegisters) decide el sinte aleatorio de la grave y su paneo
    state.piece = Composer.compose({
      numTracks,
      motifs,
      formParts,
      cellLength,
      scale: Generator.resolveScale(ui.scale),
      key: Generator.resolveKey(ui.key),
      repeatsByLetter: plan.repeats,
      modulation: Generator.resolveModulation(ui.modulation),
      pad: ui.pad === 'random' ? Math.random() < PAD_CHANCE : ui.pad === 'on',
      drums: ui.drums === 'random' ? Math.random() < DRUMS_CHANCE : ui.drums === 'on'
    });
    // con pista de acordes o de percusión, piece.numTracks las cuenta (numTracks son las melódicas)
    const allTracks = state.piece.numTracks;
    const configs = [];
    const resolved = [];
    for (let t = 0; t < allTracks; t++) {
      const preset = resolvePreset(t, ui);
      const settings = settingsOf(t);
      // el reparto estéreo se recalcula salvo que el usuario haya movido el paneo a mano
      if (!settings.panTouched) settings.pan = spreadPan(t, state.piece.trackRegisters, [state.piece.padTrack, state.piece.drumTrack]);
      if (isDrumTrack(t)) state.drumResolved = preset;
      else if (isPadTrack(t)) state.padResolved = preset;
      else resolved.push(preset);
      configs.push({ preset: toEnginePreset(t, preset), volume: settings.volume, reverb: settings.reverb, delay: settings.delay, pan: settings.pan });
    }
    state.resolvedPresets = resolved;
    AudioEngine.setupTracks(configs);
    MidiEngine.setTrackChannels(Array.from({ length: allTracks }, (_, t) => settingsOf(t).midiChannel));
    applyAudibility();

    updateRandomTonalityLabels();
    // El cursor de una pausa previa no vale para la pieza nueva (compose
    // rebobina a 0); si no, vizRefresh (retune, resize, vista) lo repondría
    state.cursorStep = -1;
    state.piece.contour = motherCell.contour;
    state.piece.motifContours = motifs.map(m => m.contour);
    const extraContours = [...new Set(motifs.slice(1).map(m => m.contour).filter(c => c !== motherCell.contour))];
    const contourInfo = extraContours.length ? `${motherCell.contour} (variaciones: ${extraContours.join(', ')})` : motherCell.contour;
    const tonalPlan = state.piece.sections.map(s => sectionKeyName(state.piece, s)).join(' → ');
    const characters = state.piece.sections.map(s => `${s.label}:${s.character ? s.character.name : '?'}${s.climax ? '*' : ''}`).join(' ');
    console.log(`Pieza generada — ${numTracks} pistas${state.piece.padTrack >= 0 ? ' + acordes' : ''}${state.piece.drumTrack >= 0 ? ' + percusión' : ''}, ${formatTime(state.piece.totalSteps * 15 / bpm)} (objetivo ${minutes} min), célula de ${cellLength} pasos, ♩=${bpm}, contorno: ${contourInfo}, forma: ${formStr}, ${optionText('select-key', state.piece.key)} ${optionText('select-scale', state.piece.scale)}, plan tonal (${state.piece.modulation}): ${tonalPlan}, carácter (* clímax): ${characters}`);

    lastShownSecond = -1;
    renderPieceBar();
    vizRender();
    Mixer.build();
    // el editor de sintes no edita kits: si su pista pasó a ser la de percusión, se cierra
    SynthEditor.ensureValid(state.piece.drumTrack >= 0 ? state.piece.drumTrack : allTracks);
    // los presets sorteados forman parte de lo que se restaura al recargar
    scheduleSave();
  }

  // Mute/solo → audible por pista en ambos motores. Con algún solo suenan solo
  // las pistas en solo (los retornos no se ven afectados); el kiosco ignora
  // ambos para no quedarse mudo sin interfaz a la vista
  function isAudible(t) {
    const kiosk = document.getElementById('checkbox-kiosk').checked;
    return kiosk || (!state.mute.has(t) && (state.solo.size === 0 || state.solo.has(t)));
  }

  function applyAudibility() {
    for (let t = 0; t < currentNumTracks(); t++) {
      const audible = isAudible(t);
      AudioEngine.setTrackAudible(t, audible);
      MidiEngine.setTrackMuted(t, !audible);
    }
    Mixer.syncMuteSolo();
  }

  function toggleMute(t) {
    if (state.mute.has(t)) state.mute.delete(t);
    else state.mute.add(t);
    applyAudibility();
    return state.mute.has(t);
  }

  function toggleSolo(t) {
    if (state.solo.has(t)) state.solo.delete(t);
    else state.solo.add(t);
    applyAudibility();
    return state.solo.has(t);
  }

  function optionText(selectId, value) {
    const opt = document.querySelector(`#${selectId} option[value="${value}"]`);
    return opt ? opt.textContent : String(value);
  }

  // La opción "Aleatoria" de escala, tonalidad y modulación muestra lo que suena ahora,
  // como el selector de preset de cada pista
  function updateRandomTonalityLabels() {
    const piece = state.piece;
    const pairs = [['select-scale', piece && piece.scale], ['select-key', piece && piece.key],
      ['select-modulation', piece && piece.modulation],
      ['select-pad', piece && (piece.padTrack >= 0 ? 'on' : 'off')],
      ['select-drums', piece && (piece.drumTrack >= 0 ? 'on' : 'off')]];
    for (const [id, value] of pairs) {
      const opt = document.querySelector(`#${id} option[value="random"]`);
      if (opt) opt.textContent = piece ? `Aleatoria (${optionText(id, value)})` : 'Aleatoria';
    }
  }

  function randomOptionLabel(trackIndex) {
    const resolved = resolvedOf(trackIndex);
    // corto para que quepa en la tira de la pista
    return resolved ? `${displayName(resolved)} · azar` : 'Aleatorio';
  }

  // Registro propio de la pista en la pieza (Composer: −1 grave, +1 aguda)
  function trackRegister(t) {
    const regs = state.piece && state.piece.trackRegisters;
    return regs ? regs[t] || 0 : 0;
  }
  function registerMark(t) {
    if (isDrumTrack(t)) return '<span class="strip-reg">◆</span>';
    if (isPadTrack(t)) return '<span class="strip-reg">≋</span>';
    const r = trackRegister(t);
    return r ? `<span class="strip-reg">${r < 0 ? '▾' : '▴'}</span>` : '';
  }
  function registerTitle(t) {
    if (isDrumTrack(t)) return ' title="Pista de percusión: su ritmo deriva de la célula de cada sección"';
    if (isPadTrack(t)) return ' title="Pista de acordes tenidos: sostiene la armonía con un sinte polifónico"';
    const r = trackRegister(t);
    return r ? ` title="${r < 0 ? 'Pista grave: una octava abajo' : 'Pista aguda: una octava arriba'}"` : '';
  }

  // Opciones del selector de preset de una pista en la consola:
  // aleatorio (con lo sorteado), presets de fábrica y de usuario; en la de
  // percusión, solo los kits
  function presetOptionsHtml(t) {
    const settings = settingsOf(t);
    const userIds = SynthEditor.getUserPresetNames().map(n => SynthEditor.USER_PREFIX + n);
    const names = isDrumTrack(t) ? AudioEngine.DRUM_KITS : AudioEngine.PRESETS.concat(userIds);
    return ['random'].concat(names).map(p => {
      const label = p === 'random' ? randomOptionLabel(t) : displayName(p);
      const selected = settings.preset === p ? ' selected' : '';
      return `<option value="${escapeHtml(p)}"${selected}>${escapeHtml(label)}</option>`;
    }).join('');
  }

  // Elección de preset en una pista (consola)
  function choosePreset(t, value) {
    const settings = settingsOf(t);
    settings.preset = value;
    // elegir un preset descarta la edición en vivo del editor de sintes
    settings.edited = null;
    const resolved = settings.preset === 'random' ? randomPresetFor(t) : settings.preset;
    setResolved(t, resolved);
    // definición completa: cambiar de preset también reemplaza la cadena de efectos
    const def = resolved.startsWith(SynthEditor.USER_PREFIX) ? SynthEditor.getUserPreset(resolved) : null;
    AudioEngine.setTrackPreset(t, def || AudioEngine.presetDef(resolved));
    SynthEditor.refreshIfOpen(t, resolved);
    scheduleSave();
  }

  // Respiro entre una pieza y la siguiente (Auto-generar / Auto-reinicio / kiosco)
  const PIECE_GAP_MS = 2000;

  function cancelNextPiece() {
    clearTimeout(state.nextPieceTimer);
    state.nextPieceTimer = null;
    MidiEngine.stopIdleClock();
  }

  async function play() {
    await AudioEngine.init();
    if (!state.piece) generate();
    if (Composer.getIsPlaying()) return;

    Composer.play(
      step => {
        state.cursorStep = step;
        vizCursor(step);
        updatePosition(step);
      },
      () => {
        state.cursorStep = -1;
        vizCursor(-1);
        setPlayingUI(false);
        updatePosition(-1);
        // El kiosco nunca se queda en silencio: sin Auto-generar ni
        // Auto-reinicio también compone otra pieza
        const ui = getUIState();
        const regenerate = ui.autogen || (ui.kiosk && !ui.autorestart);
        if (!regenerate && !ui.autorestart) return;
        // Se compone ya, para que las pistas salientes se desvanezcan con su
        // cola (AudioEngine.setupTracks) durante el respiro previo a la nueva
        if (regenerate) generate();
        cancelNextPiece();
        // El reloj MIDI sigue en reposo durante el respiro (sin start): así el
        // receptor conserva el tempo en las colas en vez de darlo por perdido
        MidiEngine.keepClockAlive();
        state.nextPieceTimer = setTimeout(() => {
          state.nextPieceTimer = null;
          play();
        }, PIECE_GAP_MS);
      }
    );
    setPlayingUI(Composer.getIsPlaying());
  }

  // Pausa: conserva la posición y el cursor marca el punto de reanudación
  function pause() {
    cancelNextPiece();
    Composer.stop();
    setPlayingUI(false);
  }

  function togglePlay() {
    if (Composer.getIsPlaying()) pause();
    else play();
  }

  // Detener: para y rebobina al inicio (Composer.stop pausa en marcha y
  // rebobina estando parado, de ahí la doble llamada)
  function stop() {
    cancelNextPiece();
    Composer.stop();
    Composer.stop();
    state.cursorStep = -1;
    vizCursor(-1);
    setPlayingUI(false);
    updatePosition(-1);
  }

  function setPlayingUI(playing) {
    document.body.classList.toggle('is-playing', playing);
    const btn = document.getElementById('btn-play');
    btn.setAttribute('aria-pressed', String(playing));
    btn.title = playing ? 'Pausar (Espacio)' : 'Reproducir (Espacio)';
    if (playing) document.getElementById('kiosk-start').hidden = true;
  }

  // Espacio = reproducir/pausar, salvo escribiendo o eligiendo en un control
  function setupKeyboard() {
    const typing = el => el && (el.tagName === 'SELECT' || el.tagName === 'TEXTAREA' ||
      (el.tagName === 'INPUT' && el.type !== 'range' && el.type !== 'checkbox'));
    document.addEventListener('keydown', e => {
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || typing(e.target)) return;
      if (e.code === 'KeyF') {
        toggleFullscreen();
        return;
      }
      // M = consola mezcladora ↔ visualización
      if (e.code === 'KeyM') {
        if (!kioskOn()) setMixer(!state.mixer);
        return;
      }
      if (e.code !== 'Space') return;
      e.preventDefault();
      togglePlay();
    });
    // un botón o interruptor con foco se activaría además en keyup
    document.addEventListener('keyup', e => {
      if (e.code === 'Space' && (e.target.tagName === 'BUTTON' || e.target.type === 'checkbox')) e.preventDefault();
    });
  }

  // ---- Barra de la pieza: tonalidad, datos, tiempo y secciones ----

  // Nombre de la tonalidad local de una sección (base + modulación por quintas)
  function keyName(semitones) {
    return optionText('select-key', ((semitones % 12) + 12) % 12);
  }

  // Tonalidad real de una sección: su tónica local (section.tonic) y, si la
  // región está en otro modo que la pieza (relativo, homónimo), ese modo —
  // corto para la barra de secciones («Am»), largo para la guía («A menor»)
  const SHORT_MODES = { minor: 'm', major: '', dorian: ' dór', mixolydian: ' mix' };
  function sectionKeyName(piece, section, long) {
    const tonic = keyName(piece.key + (section.tonic !== undefined ? section.tonic : section.keyOffset));
    const local = section.localScale || piece.scale;
    if (long) return `${tonic} ${optionText('select-scale', local).toLowerCase()}`;
    // Si alguna sección cambia de modo (relativo, homónimo) todas llevan su
    // sufijo: con solo las ajenas a la escala de la pieza, Sol# menor y Sol#
    // mayor se escribían igual («G#») en una pieza menor
    const mixed = piece.sections.some(sec => (sec.localScale || piece.scale) !== piece.scale);
    return mixed ? tonic + (SHORT_MODES[local] || '') : tonic;
  }

  const ARRIVALS = {
    dominant: 'a la dominante', subdominant: 'a la subdominante',
    relative: 'al relativo', parallel: 'al homónimo'
  };

  function stepSeconds() {
    return 60 / getUIState().tempo / 4;
  }

  function formatTime(seconds) {
    const s = Math.max(0, Math.round(seconds));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  const capitalize = s => s.charAt(0).toUpperCase() + s.slice(1);

  function renderPieceBar() {
    const piece = state.piece;
    const keyEl = document.getElementById('piece-key');
    const facts = document.getElementById('piece-facts');
    const bar = document.getElementById('section-bar');
    if (!piece) {
      keyEl.textContent = '—';
      facts.innerHTML = '';
      bar.innerHTML = '';
      return;
    }
    keyEl.innerHTML = `${escapeHtml(keyName(piece.key))}<span class="scale-name">${escapeHtml(optionText('select-scale', piece.scale).toLowerCase())}</span>`;
    const form = piece.sections.map(s => s.label).join('–');
    facts.innerHTML = [
      ['forma', form],
      ['contorno', piece.contour ? capitalize(piece.contour) : '—'],
      ['pistas', melodicTracks(piece) + (piece.padTrack >= 0 ? ' + acordes' : '') + (piece.drumTrack >= 0 ? ' + percusión' : '')],
      ['célula', `${piece.cellLength} pasos`, 'fact-cell']
    ].map(([label, value, cls]) => `<span class="${cls || ''}"><span class="fact-label">${label}</span><b>${escapeHtml(String(value))}</b></span>`).join('');

    bar.innerHTML = piece.sections.map((s, i) => {
      const local = sectionKeyName(piece, s);
      const modulated = !!(s.keyOffset || s.mode);
      const arrival = s.arrival ? ` (modula ${ARRIVALS[s.arrival]})` : '';
      const character = s.character ? ` · carácter ${s.character.name}` : '';
      const climax = s.climax ? ' · clímax' : '';
      const title = `Sección ${s.label}${character} · ${s.totalRepeats} repeticiones · tonalidad ${sectionKeyName(piece, s, true)}${arrival}${climax}${s.recap ? ' · recapitulación' : ''}`;
      return `<div class="sec${s.recap ? ' recap' : ''}" data-index="${i}" style="flex: ${s.lengthSteps} 1 0" title="${escapeHtml(title)}">` +
        `<span class="sec-letter">${escapeHtml(s.label)}</span>` +
        `<span class="sec-key${modulated ? ' modulated' : ''}">${escapeHtml(local)}</span></div>`;
    }).join('') + '<div class="section-fill"></div><div class="section-head"></div>';

    updatePosition(Composer.getIsPlaying() || state.cursorStep >= 0 ? state.cursorStep : -1);
  }

  // Pistas con motivos: sin la de acordes ni la de percusión
  function melodicTracks(piece) {
    return piece.numTracks - (piece.padTrack >= 0 ? 1 : 0) - (piece.drumTrack >= 0 ? 1 : 0);
  }

  // Apartado «En esta pieza» de la guía: la teoría aplicada a lo que suena
  function renderGuidePiece() {
    const el = document.getElementById('guide-piece');
    const piece = state.piece;
    if (!piece) {
      el.innerHTML = '<p class="guide-empty">Aún no hay pieza: pulsa Generar y vuelve a abrir la guía.</p>';
      return;
    }
    const form = piece.sections.map(s => s.label).join('–');
    const letters = [...new Set(piece.sections.map(s => s.label))];
    const contours = piece.motifContours || [piece.contour];
    const otherContours = [...new Set(contours.slice(1).filter(c => c && c !== piece.contour))];
    const recap = piece.sections.find(s => s.recap);
    const chordSteps = [...new Set(piece.sections.map(s => s.chordSteps).filter(Boolean))];
    const harmonyFact = !piece.harmony
      ? 'sin plan armónico (la cromática no tiene tríadas por grados)'
      : piece.harmony.active === false
        ? 'plan en pausa: la escala actual (cromática) no tiene tríadas por grados'
        : `una progresión por letra, un acorde cada ${chordSteps.join(' o ')} pasos, que arranca en cada frase; las frases internas cierran ` +
          `en semicadencia (antecedente) o en cadencia perfecta o rota (consecuente); al final de sección, semicadencia, ` +
          `preparación (pivote y V/x) antes de cada modulación y cadencia perfecta (V–I) al final; en menor y dórica el V lleva sensible`;
    // Ruta del plan tonal: las tonalidades en orden, sin repetir las seguidas
    // (la vuelta recorre la ida al revés)
    const MODULATION_NAMES = { real: 'real', soft: 'suave', none: 'ninguna' };
    const route = [];
    for (const s of piece.sections) {
      const name = sectionKeyName(piece, s, true);
      if (route[route.length - 1] !== name) route.push(name);
    }
    const arrivals = [...new Set(piece.sections.map(s => s.arrival).filter(Boolean))].map(a => ARRIVALS[a]);
    const tonalFact = piece.modulation === 'none'
      ? 'sin modulación (Modulación: ninguna)'
      : route.length > 1
        ? `modulación ${MODULATION_NAMES[piece.modulation] || piece.modulation}: ${route.join(' → ')} (pasos ${arrivals.join(', ')})`
        : 'sin modulación (pocas secciones)';
    // Plan formal: clímax, vuelta de A y retransición
    const formPlan = piece.form;
    const ordinal = i => `la ${i + 1}.ª`;
    let formFact = '—';
    if (formPlan) {
      const cs = piece.sections[formPlan.climaxSection];
      const parts = [`clímax en la sección ${cs.label} (${ordinal(formPlan.climaxSection)}), al ${Math.round(100 * formPlan.climax)} % de la pieza: ` +
        'ahí culminan a la vez la densidad (Energía), la dinámica y la lejanía tonal'];
      if (formPlan.returnIndex > 0) parts.push(`vuelta de ${piece.sections[0].label} en ${ordinal(formPlan.returnIndex)} sección`);
      const rt = formPlan.retransition;
      if (rt) {
        const bars = rt.lengthSteps / 16;
        parts.push(`retransición al final de ${ordinal(rt.section)} sección: ${bars} ${bars === 1 ? 'compás' : 'compases'} sobre la dominante, en ${rt.shape}`);
      }
      formFact = parts.join('; ');
    }
    const characterFact = formPlan
      ? letters.map(l => {
        const c = formPlan.characters[l];
        return `${l} ${c.name}`;
      }).join(', ')
      : '—';
    const facts = [
      ['Forma', `${form} — ${piece.sections.length} secciones con ${letters.length} materiales distintos (${letters.join(', ')})`],
      ['Carácter', characterFact],
      ['Plan formal', formFact],
      ['Tonalidad', `${keyName(piece.key)} ${optionText('select-scale', piece.scale).toLowerCase()}`],
      ['Célula', `${piece.cellLength} pasos (${piece.cellLength / 16} ${piece.cellLength === 16 ? 'compás' : 'compases'} de 4/4)`],
      ['Contorno', capitalize(piece.contour || '—') + (otherContours.length ? `; variaciones recontorneadas con ${otherContours.map(capitalize).join(', ')}` : '')],
      ['Motivos', `${contours.length}: la madre y ${contours.length - 1} variaciones`],
      ['Pistas', `${melodicTracks(piece)} melódicas`
        + (piece.padTrack >= 0 ? `; la ${piece.padTrack + 1}, de acordes tenidos (≋), sostiene la armonía del plan con conducción de voces` : '')
        + (piece.drumTrack >= 0 ? `; la ${piece.drumTrack + 1}, de percusión (◆), deriva su ritmo de la célula de cada sección` : '')],
      ['Duración', `${formatTime(piece.totalSteps * stepSeconds())} a ♩=${getUIState().tempo} (${piece.totalSteps} pasos)`],
      ['Armonía', harmonyFact],
      ['Plan tonal', tonalFact],
      ['Recapitulación', recap ? `sección ${recap.label} (la ${piece.sections.indexOf(recap) + 1}.ª), pista ${recap.recapTrack + 1}` : 'ninguna']
    ];
    // Progresión en bucle de la letra y el cierre real de la sección (los
    // acordes de cadencia sustituyen al final del bucle); antes de una
    // modulación, el pivote (con su cifrado en la tonalidad nueva) y el V/x
    const CADENCES = { authentic: 'perfecta', half: 'semicadencia', modulating: 'prepara', deceptive: 'rota' };
    const chordName = c => (c.pivotOf && !c.label.includes('/') ? `${c.label}=${c.pivotOf}` : c.label);
    const harmonyOf = s => {
      if (!piece.harmony || piece.harmony.active === false || !s.chords.length) return '—';
      const close = s.chords.slice(-2).map(chordName).join('–');
      return `${s.chords.slice(0, 4).map(c => c.label).join('–')}${s.chords.length > 4 ? '…' : ''} · ` +
        `${CADENCES[s.cadence] || ''} ${close}`;
    };
    // Carácter: registro (octavas sobre la exposición), densidad y nivel
    const DENSITY_NAMES = { sparse: 'textura rala', normal: 'textura media', dense: 'textura densa' };
    const characterOf = s => {
      const c = s.character;
      if (!c) return '';
      const reg = c.register > 0 ? 'agudo' : c.register < 0 ? 'grave' : 'registro medio';
      const level = c.level > 1.02 ? 'forte' : c.level < 0.98 ? 'piano' : 'mezzo';
      return `${c.name} · ${reg}, ${DENSITY_NAMES[c.density]}, ${level}, ${c.tracks.length} ${c.tracks.length === 1 ? 'pista' : 'pistas'}`;
    };
    const harmonyActive = !!(piece.harmony && piece.harmony.active !== false);
    // Frases: cuántas, de cuántos compases, y la cadencia de cada una
    const phrasesOf = s => {
      if (!s.phrases || !s.phrases.length) return '';
      const bars = s.phrases[0].lengthSteps / 16;
      const cad = harmonyActive ? ': ' + s.phrases.map(p => CADENCES[p.cadence] || '·').join(' · ') : '';
      return `${s.phrases.length} × ${bars} ${bars === 1 ? 'compás' : 'comp.'}${cad}`;
    };
    const roles = s => [
      s.climax ? 'clímax' : '',
      s.retransition ? `retransición (${s.retransition.shape})` : '',
      s.recap ? 'recapitulación' : ''
    ].filter(Boolean).join(' · ');
    const rows = piece.sections.map((s, i) => {
      const fifths = s.fifthOffset ? ` (${s.fifthOffset > 0 ? '+' : '−'}${Math.abs(s.fifthOffset)})` : '';
      return `<tr${s.recap ? ' class="recap"' : ''}><td>${i + 1}</td><td><b>${escapeHtml(s.label)}</b></td>` +
        `<td>${escapeHtml(characterOf(s))}</td>` +
        `<td>${s.totalRepeats}×</td><td>${escapeHtml(sectionKeyName(piece, s, true) + fifths)}</td>` +
        `<td>${s.arrival ? escapeHtml(ARRIVALS[s.arrival]) : ''}</td>` +
        `<td>${escapeHtml(phrasesOf(s))}</td>` +
        `<td>${escapeHtml(harmonyOf(s))}</td><td>${escapeHtml(roles(s))}</td></tr>`;
    }).join('');
    el.innerHTML =
      '<dl class="guide-facts">' + facts.map(([k, v]) => `<dt>${k}</dt><dd>${escapeHtml(v)}</dd>`).join('') + '</dl>' +
      '<div class="guide-table-wrap"><table class="guide-sections"><thead><tr><th>#</th><th>Letra</th><th>Carácter</th><th>Repeticiones</th>' +
      '<th>Tonalidad (quintas)</th><th>Modula</th><th>Frases y cadencias</th><th>Acordes</th><th></th></tr></thead>' +
      `<tbody>${rows}</tbody></table></div>`;
  }

  let lastShownSecond = -1;

  // Posición de reproducción en la barra (step < 0: al inicio, sin cabezal)
  function updatePosition(step) {
    const piece = state.piece;
    if (!piece) return;
    const bar = document.getElementById('section-bar');
    const at = Math.max(0, step);
    const pct = `${(100 * at) / piece.totalSteps}%`;
    const fill = bar.querySelector('.section-fill');
    const head = bar.querySelector('.section-head');
    if (fill) fill.style.width = pct;
    if (head) head.style.left = pct;
    bar.classList.toggle('has-head', step >= 0);

    const current = step >= 0 ? piece.sections.findIndex(s => at >= s.startStep && at < s.startStep + s.lengthSteps) : -1;
    bar.querySelectorAll('.sec').forEach((el, i) => el.classList.toggle('current', i === current));

    const elapsed = Math.floor(at * stepSeconds());
    if (step >= 0 && elapsed === lastShownSecond) return;
    lastShownSecond = step >= 0 ? elapsed : -1;
    document.getElementById('piece-time').innerHTML =
      `<b>${formatTime(at * stepSeconds())}</b> / ${formatTime(piece.totalSteps * stepSeconds())}`;
  }

  function setupPieceBar() {
    document.getElementById('section-bar').addEventListener('click', e => {
      const sec = e.target.closest('.sec');
      if (!sec || !state.piece) return;
      const step = state.piece.sections[parseInt(sec.dataset.index)].startStep;
      Composer.seek(step);
      // en marcha el cursor lo mueve el próximo paso; en pausa se marca ya
      if (!Composer.getIsPlaying()) {
        state.cursorStep = step;
        vizCursor(step);
      }
      lastShownSecond = -1;
      updatePosition(step);
    });
  }

  // ---- Faders: el tramo activo de cada slider lo pinta el CSS con
  // --from/--to; bipolar (desde el centro) si el mínimo es negativo ----

  function syncRangeFill(input) {
    const min = input.min === '' ? 0 : parseFloat(input.min);
    const max = input.max === '' ? 100 : parseFloat(input.max);
    const span = max - min || 1;
    const pos = (100 * (parseFloat(input.value) - min)) / span;
    const zero = min < 0 && max > 0 ? (100 * -min) / span : 0;
    input.style.setProperty('--from', `${Math.min(zero, pos)}%`);
    input.style.setProperty('--to', `${Math.max(zero, pos)}%`);
  }

  function syncRangeFills(root) {
    (root || document).querySelectorAll('input[type="range"]').forEach(syncRangeFill);
  }

  function setupRangeFills() {
    document.addEventListener('input', e => {
      if (e.target.type === 'range') syncRangeFill(e.target);
    }, true);
    // sliders creados después (editor de sintes) o con value fijado por código
    let pending = false;
    new MutationObserver(() => {
      if (pending) return;
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        syncRangeFills();
      });
    }).observe(document.body, { childList: true, subtree: true });
    syncRangeFills();
  }

  // ---- Pantalla completa y modo kiosco ----

  function requestFullscreen() {
    const el = document.documentElement;
    if (document.fullscreenElement || !el.requestFullscreen) return;
    el.requestFullscreen().catch(() => { /* sin gesto o denegado */ });
  }

  // F = pantalla completa (fuera del kiosco también)
  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else requestFullscreen();
  }

  const kioskOn = () => document.getElementById('checkbox-kiosk').checked;

  // Pantalla siempre encendida mientras el kiosco esté activo. El navegador
  // suelta el bloqueo al ocultarse la pestaña; se vuelve a pedir al mostrarse
  let wakeLock = null;
  let wakeLockPending = false;

  async function updateWakeLock() {
    const want = kioskOn() && document.visibilityState === 'visible';
    if (want && !wakeLock && !wakeLockPending && navigator.wakeLock) {
      wakeLockPending = true;
      try {
        const lock = await navigator.wakeLock.request('screen');
        lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; });
        wakeLock = lock;
      } catch (e) {
        // denegado (ahorro de batería, política): la pantalla podrá apagarse
      }
      wakeLockPending = false;
      // el kiosco pudo apagarse mientras se esperaba el bloqueo
      if (!kioskOn()) updateWakeLock();
    } else if (!want && wakeLock) {
      const lock = wakeLock;
      wakeLock = null;
      lock.release().catch(() => {});
    }
  }

  // Interfaz oculta tras IDLE_MS sin actividad (solo kiosco y sonando, sin
  // diálogos abiertos); cualquier movimiento, toque o tecla la devuelve
  const IDLE_MS = 4000;
  let idleTimer = null;

  function setIdle(idle) {
    if (document.body.classList.contains('ui-idle') === idle) return;
    document.body.classList.toggle('ui-idle', idle);
    // el piano roll 2D no observa su contenedor (la vista 3D sí)
    if (state.view === '2d') vizRefresh();
  }

  function pokeActivity() {
    setIdle(false);
    clearTimeout(idleTimer);
    if (!kioskOn()) return;
    idleTimer = setTimeout(() => {
      if (kioskOn() && Composer.getIsPlaying() && !document.querySelector(':popover-open')) setIdle(true);
      else pokeActivity();
    }, IDLE_MS);
  }

  // Sin permiso de autoplay, el primer gesto en cualquier parte arranca el
  // audio y pide pantalla completa (ambas cosas exigen gesto). Sobre un
  // control solo se pide pantalla completa: el control hace lo suyo (▶ ya
  // reproduce, y reproducir aquí además haría que su clic pausara)
  function armFirstGesture() {
    const onGesture = e => {
      document.removeEventListener('pointerdown', onGesture, true);
      document.removeEventListener('keydown', onGesture, true);
      if (!kioskOn()) return;
      requestFullscreen();
      document.getElementById('kiosk-start').hidden = true;
      const onControl = e.target.closest && e.target.closest('button, input, select, label, .sec, [popover]');
      if (!onControl && !Composer.getIsPlaying()) play();
    };
    document.addEventListener('pointerdown', onGesture, true);
    document.addEventListener('keydown', onGesture, true);
  }

  // Arranque al cargar con el kiosco activo: si la política de autoplay lo
  // permite (p. ej. Chrome con --autoplay-policy=no-user-gesture-required)
  // suena ya; si no, el contexto queda suspendido y se espera el primer gesto
  // con un aviso a pantalla completa
  function kioskBoot() {
    if (!kioskOn()) return;
    armFirstGesture();
    AudioEngine.init(); // sin await: sin permiso de autoplay queda pendiente
    setTimeout(() => {
      if (!kioskOn() || Composer.getIsPlaying()) return;
      if (AudioEngine.isRunning()) play();
      else document.getElementById('kiosk-start').hidden = false;
    }, 300);
  }

  // El kiosco oculta la interfaz: la consola se cierra y no se puede abrir
  // mientras esté activo
  function syncKioskMixer() {
    const on = kioskOn();
    if (on) setMixer(false);
    const btn = document.getElementById('btn-mixer');
    btn.disabled = on;
    btn.title = on
      ? 'La consola no está disponible en modo kiosco (desactívalo en Salida)'
      : 'Consola mezcladora: canales, inserts, envíos, retornos y master (M)';
  }

  function setupKiosk() {
    const checkbox = document.getElementById('checkbox-kiosk');
    checkbox.addEventListener('change', e => {
      updateWakeLock();
      pokeActivity();
      applyAudibility();
      syncKioskMixer();
      // solo un clic real (no la restauración de ajustes) entra o sale del
      // kiosco en el acto: pantalla completa y reproducción exigen gesto
      if (!e.isTrusted) return;
      if (checkbox.checked) {
        requestFullscreen();
        if (!Composer.getIsPlaying()) play();
      } else {
        document.getElementById('kiosk-start').hidden = true;
        if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      }
    });
    document.addEventListener('visibilitychange', updateWakeLock);
    for (const type of ['pointerdown', 'keydown', 'wheel']) {
      document.addEventListener(type, pokeActivity, { passive: true, capture: true });
    }
    // Chrome emite pointermove sin desplazamiento cuando la página cambia bajo
    // un puntero quieto; no cuentan como actividad
    document.addEventListener('pointermove', e => {
      if (e.movementX || e.movementY) pokeActivity();
    }, { passive: true, capture: true });
  }

  // Cadena de inserts vigente de una pista: la de su edición o, si no hay, la
  // de su preset efectivo
  function chainOf(t) {
    const settings = settingsOf(t);
    const def = settings.edited || SynthEditor.defFromName(resolvedOf(t) || 'Synth');
    return def.chain || [];
  }

  function setupSynthEditor() {
    SynthEditor.init({
      // El editor solo toca el sinte: def trae base y params, y la cadena de
      // inserts (con su bypass) es la vigente, que se edita en la consola
      onChange: (t, def) => {
        if (!isPadTrack(t) && !isDrumTrack(t)) ensureTrackSettings(t + 1);
        settingsOf(t).edited = { base: def.base, params: def.params, chain: JSON.parse(JSON.stringify(chainOf(t))) };
        scheduleSave();
      },
      chainOf,
      onPresetsChanged: () => {
        // limpia elecciones que apunten a presets de usuario borrados
        const valid = new Set(SynthEditor.getUserPresetNames().map(n => SynthEditor.USER_PREFIX + n));
        state.trackSettings.forEach((settings, i) => {
          if (settings.preset.startsWith(SynthEditor.USER_PREFIX) && !valid.has(settings.preset)) {
            settings.preset = 'random';
            state.resolvedPresets[i] = null;
          }
        });
        if (state.padSettings.preset.startsWith(SynthEditor.USER_PREFIX) && !valid.has(state.padSettings.preset)) {
          state.padSettings.preset = 'random';
          state.padResolved = null;
        }
        Mixer.build();
        scheduleSave();
      },
      onPresetSaved: (t, name) => {
        const settings = settingsOf(t);
        settings.preset = SynthEditor.USER_PREFIX + name;
        settings.edited = null;
        setResolved(t, settings.preset);
        Mixer.build();
        scheduleSave();
      }
    });
  }

  // La consola lee y escribe los ajustes de App a través de estos callbacks
  function setupMixer() {
    // Ajustes de bus: reverb y delay viven en state.bus; el master, en el
    // slider del diálogo Salida (fuente de su persistencia y de AudioEngine,
    // vía su evento input)
    const BUS = {
      revdecay: { label: 'Decay', title: 'Duración de la cola del reverb', format: v => `${v.toFixed(1)}s` },
      delaydiv: { label: 'Subdiv', title: 'Subdivisión rítmica del delay (sigue al tempo)',
        format: v => AudioEngine.DELAY_SUBDIVISIONS[Math.round(v)].label },
      feedback: { label: 'Feedback', title: 'Realimentación del delay (cantidad de repeticiones)', format: v => v.toFixed(2) }
    };
    const master = document.getElementById('slider-master');
    Mixer.init('mixer-container', {
      hasPiece: () => !!state.piece,
      numTracks: currentNumTracks,
      settingsOf,
      resolvedOf,
      // la pista de percusión no abre el editor de sintes (un kit no es un motor)
      trackHead: t => ({ mark: registerMark(t), title: registerTitle(t), editable: !isDrumTrack(t) }),
      presetOptionsHtml,
      choosePreset,
      openEditor: t => SynthEditor.open(t, resolvedOf(t) || 'Synth', settingsOf(t).edited),
      // la consola ya editó settings.edited en el sitio; el editor de sintes
      // no guarda la cadena, así que no hay nada que refrescar en él
      commitEdited: scheduleSave,
      toggleMute,
      toggleSolo,
      isMuted: t => state.mute.has(t),
      isSoloed: t => state.solo.has(t),
      isAudible,
      save: scheduleSave,
      bus: {
        get: name => {
          if (name === 'master') return { value: parseFloat(master.value), def: AudioEngine.DEFAULT_MASTER_VOLUME };
          const r = BUS_RANGES[name];
          // la perilla solo se ajusta al paso si es discreto (subdivisión);
          // feedback y decay se redondean al guardarlos en setBus
          return { ...BUS[name], value: state.bus[name], def: r.def, min: r.min, max: r.max, step: name === 'delaydiv' ? 1 : null };
        },
        set: (name, value) => {
          if (name !== 'master') {
            setBus(name, value);
            return;
          }
          master.value = String(value);
          master.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }
    });
  }

  function init() {
    const saved = loadSettings() || FIRST_VISIT_SETTINGS;
    setupMixer();
    setupUI(saved);
    setupKeyboard();
    setupPieceBar();
    setupSynthEditor();
    setupKiosk();
    restoreSettings(saved);
    updateLabels();
    Visualizer.init('grid-canvas');
    generate();
    setupRangeFills();
    kioskBoot();
    // Autosave global: cualquier input/change que burbujee (topbar, diálogos,
    // selector de canal MIDI de la consola) reprograma el guardado. Se engancha tras restaurar para
    // no guardar en medio de la propia restauración; el editor de sintes pasa
    // por sus callbacks (onChange/onPresetsChanged/onPresetSaved)
    document.addEventListener('input', scheduleSave);
    document.addEventListener('change', scheduleSave);
  }

  return {
    init, generate, play, stop, toggleMute, toggleSolo,
    isMuted: t => state.mute.has(t),
    isSoloed: t => state.solo.has(t)
  };
})();

document.addEventListener('DOMContentLoaded', () => {
  App.init();
});
