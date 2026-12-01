export class ScoreFollowerEngine {
  constructor() {
    this.audioCtx = null
    this.mediaStream = null
    this.analyser = null
    this.freqData = null
    this.rafId = null

    this.isRunning = false
    this.timeline = []
    this.currentIndex = 0

    // Configuración
    this.bpm = 90
    this.guitarOctaveOffset = -12 // La guitarra suena 1 octava más grave de lo escrito
    this.sensitivity = 0.55       // Umbral relativo de energía (0.35 = muy sensible, 0.75 = estricto)

    // Control temporal para evitar doble disparo y avanzar silencios
    this.lastAdvanceTime = 0
    this.minStepIntervalMs = 95
    this.restTimerId = null

    // Callbacks
    this.onPositionChange = null
    this.onFinish = null
    this.onSignalLevel = null
  }

  // Convierte la partitura en una lista lineal de eventos reproducibles/seguibles
  loadScore(score, startMeasureIdx = 0) {
    this.timeline = []
    this.bpm = Number(score.bpm) || 90
    this.guitarOctaveOffset = score.instrument === 'guitar' ? -12 : 0

    const durationMap = { w: 4, h: 2, q: 1, '8': 0.5, '16': 0.25 }

    score.measures.forEach((measure, mIdx) => {
      if (mIdx < startMeasureIdx) return
      measure.events.forEach((ev, eIdx) => {
        const baseBeats = durationMap[ev.duration] || 1
        const beats = ev.dotted ? baseBeats * 1.5 : baseBeats
        const midis = ev.isRest
          ? []
          : ev.notes.map((n) => n.midi + this.guitarOctaveOffset)

        this.timeline.push({
          measureIdx: mIdx,
          eventIdx: eIdx,
          isRest: ev.isRest,
          midis,
          beats,
        })
      })
    })

    this.currentIndex = 0
  }

  setSensitivity(value) {
    this.sensitivity = Math.max(0.25, Math.min(0.85, Number(value) || 0.55))
  }

  async start(score, startMeasureIdx = 0, callbacks = {}) {
    this.stop()
    this.loadScore(score, startMeasureIdx)
    if (this.timeline.length === 0) return

    this.onPositionChange = callbacks.onPositionChange || null
    this.onFinish = callbacks.onFinish || null
    this.onSignalLevel = callbacks.onSignalLevel || null
    this.onEventEvaluated = callbacks.onEventEvaluated || null
    this.evaluationMode = Boolean(callbacks.evaluationMode)

    this.mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        autoGainControl: false,
        noiseSuppression: false,
        voiceIsolation: false,
      },
      video: false,
    })

    const AudioCtx = window.AudioContext || window.webkitAudioContext
    this.audioCtx = new AudioCtx()
    if (this.audioCtx.state === 'suspended') {
      await this.audioCtx.resume()
    }

    const source = this.audioCtx.createMediaStreamSource(this.mediaStream)
    this.analyser = this.audioCtx.createAnalyser()
    // 4096 da buena resolución en graves de guitarra (~10.7 Hz por bin) con baja latencia
    this.analyser.fftSize = 4096
    this.analyser.smoothingTimeConstant = 0.25
    this.freqData = new Float32Array(this.analyser.frequencyBinCount)
    source.connect(this.analyser)

    this.isRunning = true
    this.lastAdvanceTime = performance.now()
    this.emitCurrentPosition()
    this.handleIfRest()

    const loop = () => {
      if (!this.isRunning) return
      this.analyzeFrame()
      this.rafId = requestAnimationFrame(loop)
    }

    loop()
  }

  stop() {
    this.isRunning = false
    if (this.rafId) {
      cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
    if (this.restTimerId) {
      clearTimeout(this.restTimerId)
      this.restTimerId = null
    }
    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach((t) => t.stop())
      this.mediaStream = null
    }
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {})
      this.audioCtx = null
    }
  }

  // Permite saltar manualmente a cualquier compás tocando la pantalla en Modo Concierto
  jumpTo(measureIdx, eventIdx = 0) {
    const idx = this.timeline.findIndex(
      (item) => item.measureIdx === measureIdx && item.eventIdx === eventIdx
    )
    if (idx !== -1) {
      this.currentIndex = idx
      this.lastAdvanceTime = performance.now()
      this.emitCurrentPosition()
      this.handleIfRest()
    }
  }

  emitCurrentPosition() {
    const item = this.timeline[this.currentIndex]
    if (item && this.onPositionChange) {
      this.onPositionChange({
        measureIdx: item.measureIdx,
        eventIdx: item.eventIdx,
      })
    }
  }

  // Si el evento actual es un silencio, avanza automáticamente según el BPM
  handleIfRest() {
    if (this.restTimerId) {
      clearTimeout(this.restTimerId)
      this.restTimerId = null
    }
    const current = this.timeline[this.currentIndex]
    if (!current || !current.isRest) return

    const ms = (60 / this.bpm) * current.beats * 1000
    this.restTimerId = setTimeout(() => {
      if (!this.isRunning) return
      this.advanceTo(this.currentIndex + 1)
    }, Math.max(120, ms))
  }

  advanceTo(nextIndex) {
    if (nextIndex >= this.timeline.length) {
      this.stop()
      if (this.onFinish) this.onFinish()
      return
    }

    const now = performance.now()
    // Ajuste suave del BPM estimado si el músico acelera o frena
    const prev = this.timeline[this.currentIndex]
    if (prev && !prev.isRest && nextIndex === this.currentIndex + 1) {
      const elapsedSec = (now - this.lastAdvanceTime) / 1000
      if (elapsedSec > 0.12 && elapsedSec < 4.0) {
        const instantBpm = (prev.beats * 60) / elapsedSec
        if (instantBpm >= 40 && instantBpm <= 220) {
          this.bpm = this.bpm * 0.8 + instantBpm * 0.2
        }
      }
    }

    this.currentIndex = nextIndex
    this.lastAdvanceTime = now
    this.emitCurrentPosition()
    this.handleIfRest()
  }

  // Convierte MIDI a energía normalizada (0..1) sumando fundamental + 2do armónico
  getMidiEnergy(midi, sampleRate) {
    const freq = 440 * Math.pow(2, (midi - 69) / 12)
    const binSize = sampleRate / this.analyser.fftSize

    const sampleBin = (targetHz) => {
      const bin = Math.round(targetHz / binSize)
      if (bin <= 1 || bin >= this.freqData.length - 1) return -100
      // Tomamos el pico en un margen de ±1 bin por ligeras variaciones de afinación
      return Math.max(
        this.freqData[bin - 1],
        this.freqData[bin],
        this.freqData[bin + 1]
      )
    }

    const dbFund = sampleBin(freq)
    const dbHarm = sampleBin(freq * 2)
    // Combinamos fundamental (65%) y 2do armónico (35%), clave en guitarra acústica
    const combinedDb = dbFund * 0.65 + dbHarm * 0.35

    // Normalizar rango típico [-85 dB .. -25 dB] a [0 .. 1]
    return Math.max(0, Math.min(1, (combinedDb + 85) / 60))
  }

  scoreEventMatch(event, sampleRate) {
    if (!event || event.isRest || event.midis.length === 0) return 0
    let sum = 0
    for (const midi of event.midis) {
      sum += this.getMidiEnergy(midi, sampleRate)
    }
    return sum / event.midis.length
  }

  analyzeFrame() {
    this.analyser.getFloatFrequencyData(this.freqData)
    const sampleRate = this.audioCtx.sampleRate

    // Nivel general de señal para el indicador visual
    let maxDb = -100
    for (let i = 4; i < 200; i++) {
      if (this.freqData[i] > maxDb) maxDb = this.freqData[i]
    }
    const signalPct = Math.max(0, Math.min(100, Math.round(((maxDb + 85) / 55) * 100)))
    if (this.onSignalLevel) this.onSignalLevel(signalPct)

    const now = performance.now()
    if (now - this.lastAdvanceTime < this.minStepIntervalMs) return

    const current = this.timeline[this.currentIndex]
    if (!current || current.isRest) return

    // Evaluamos el evento actual y los 2 siguientes (lookahead para nunca trabarse)
    const score0 = this.scoreEventMatch(current, sampleRate)
    const next1 = this.timeline[this.currentIndex + 1]
    const next2 = this.timeline[this.currentIndex + 2]

    // 1. Si suena claro el evento actual
    if (score0 >= this.sensitivity) {
      if (this.evaluationMode && this.onEventEvaluated) {
        // Verificar si el ritmo fue preciso respecto al BPM
        const expectedMs = (60 / this.bpm) * current.beats * 1000
        const elapsedMs = now - this.lastAdvanceTime
        const timingRatio = expectedMs > 0 ? Math.abs(elapsedMs - expectedMs) / expectedMs : 0

        // Verde si entró a tiempo y con buena energía; Amarillo si hubo desfase rítmico o acorde débil
        const status = (timingRatio <= 0.38 && score0 >= this.sensitivity + 0.05)
          ? 'correct'
          : 'warning'

        this.onEventEvaluated({
          measureIdx: current.measureIdx,
          eventIdx: current.eventIdx,
          status,
        })
      }
      this.advanceTo(this.currentIndex + 1)
      return
    }

    // 2. Lookahead: si el músico saltó la nota actual y ya tocó la siguiente -> Rojo en la saltada
    if (next1 && !next1.isRest) {
      const score1 = this.scoreEventMatch(next1, sampleRate)
      if (score1 >= this.sensitivity + 0.1) {
        if (this.evaluationMode && this.onEventEvaluated) {
          this.onEventEvaluated({
            measureIdx: current.measureIdx,
            eventIdx: current.eventIdx,
            status: 'error',
          })
          this.onEventEvaluated({
            measureIdx: next1.measureIdx,
            eventIdx: next1.eventIdx,
            status: 'correct',
          })
        }
        this.advanceTo(this.currentIndex + 2)
        return
      }
    }

    if (next2 && !next2.isRest) {
      const score2 = this.scoreEventMatch(next2, sampleRate)
      if (score2 >= this.sensitivity + 0.15) {
        if (this.evaluationMode && this.onEventEvaluated) {
          this.onEventEvaluated({ measureIdx: current.measureIdx, eventIdx: current.eventIdx, status: 'error' })
          if (next1 && !next1.isRest) {
            this.onEventEvaluated({ measureIdx: next1.measureIdx, eventIdx: next1.eventIdx, status: 'error' })
          }
          this.onEventEvaluated({ measureIdx: next2.measureIdx, eventIdx: next2.eventIdx, status: 'correct' })
        }
        this.advanceTo(this.currentIndex + 3)
      }
    }
  }
}