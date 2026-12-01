import {
  BasicPitch,
  outputToNotesPoly,
  noteFramesToTime,
  addPitchBendsToNoteEvents,
} from '@spotify/basic-pitch'
import { MetronomeEngine } from '../audio/MetronomeEngine'

const MODEL_URL = '/models/basic-pitch/model.json'

export class PolyphonicAmanuenseEngine {
  constructor() {
    this.metronome = new MetronomeEngine()
    this.basicPitch = null

    this.mediaStream = null
    this.mediaRecorder = null
    this.audioChunks = []

    // Para el indicador visual de ondas en vivo
    this.vizAudioCtx = null
    this.vizAnalyser = null
    this.vizBuffer = null
    this.vizRafId = null

    this.isRecording = false
    this.inCountIn = false
    this.countInBeatsLeft = 0

    // Configuración musical
    this.bpm = 90
    this.numerator = 4
    this.denominator = 4
    this.quantizeBeats = 0.5
    this.octaveOffset = 0

    // Callbacks
    this.onCountIn = null
    this.onBeat = null
    this.onProgress = null
    this.onTranscriptionReady = null
    this.onWaveform = null
  }

  async start(options = {}) {
    this.cancel()

    this.bpm = Number(options.bpm) || 90
    this.numerator = Number(options.numerator) || 4
    this.denominator = Number(options.denominator) || 4
    this.quantizeBeats = Number(options.quantizeBeats) || 0.5
    this.octaveOffset = Number(options.octaveOffset) || 0

    this.onCountIn = options.onCountIn || null
    this.onBeat = options.onBeat || null
    this.onProgress = options.onProgress || null
    this.onTranscriptionReady = options.onTranscriptionReady || null
    this.onWaveform = options.onWaveform || null

    // 1. Pedir micrófono crudo
    this.mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        autoGainControl: false,
        noiseSuppression: false,
        voiceIsolation: false,
      },
      video: false,
    })

    // 2. Iniciar analizador visual de ondas inmediatamente (incluso durante la cuenta)
    this.startWaveformMonitor(this.mediaStream)

    this.audioChunks = []
    this.mediaRecorder = new MediaRecorder(this.mediaStream)
    this.mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.audioChunks.push(e.data)
    }

    // 3. Preparar metrónomo con 1 compás de cuenta regresiva
    this.isRecording = true
    this.inCountIn = options.countIn !== false
    this.countInBeatsLeft = this.inCountIn ? this.numerator : 0

    this.metronome.setBpm(this.bpm)
    this.metronome.setTimeSignature(this.numerator, this.denominator)
    this.metronome.setVolume(options.clickMuted ? 0 : 0.65)

    if (!this.inCountIn) {
      this.mediaRecorder.start(250)
      if (this.onCountIn) this.onCountIn(0, this.numerator)
    }

    await this.metronome.start((beatIdx) => {
      if (this.inCountIn) {
        const currentCount = this.numerator - this.countInBeatsLeft + 1
        if (this.onCountIn) this.onCountIn(currentCount, this.numerator)
        this.countInBeatsLeft--

        if (this.countInBeatsLeft <= 0) {
          const beatMs = (60 / this.bpm) * (4 / this.denominator) * 1000
          setTimeout(() => {
            if (!this.isRecording) return
            this.inCountIn = false
            if (this.mediaRecorder && this.mediaRecorder.state === 'inactive') {
              this.mediaRecorder.start(250)
            }
            if (this.onCountIn) this.onCountIn(0, this.numerator)
          }, Math.max(40, beatMs - 30))
        }
        return
      }

      if (this.onBeat) this.onBeat(beatIdx)
    })
  }

  startWaveformMonitor(stream) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext
    this.vizAudioCtx = new AudioCtx()
    if (this.vizAudioCtx.state === 'suspended') {
      this.vizAudioCtx.resume()
    }

    const source = this.vizAudioCtx.createMediaStreamSource(stream)
    this.vizAnalyser = this.vizAudioCtx.createAnalyser()
    this.vizAnalyser.fftSize = 1024
    this.vizBuffer = new Float32Array(this.vizAnalyser.fftSize)
    source.connect(this.vizAnalyser)

    const loop = () => {
      if (!this.vizAnalyser) return
      this.vizAnalyser.getFloatTimeDomainData(this.vizBuffer)

      let sumSq = 0
      for (let i = 0; i < this.vizBuffer.length; i++) {
        sumSq += this.vizBuffer[i] * this.vizBuffer[i]
      }
      const rms = Math.sqrt(sumSq / this.vizBuffer.length)

      if (this.onWaveform) {
        this.onWaveform(this.vizBuffer, rms)
      }
      this.vizRafId = requestAnimationFrame(loop)
    }

    loop()
  }

  stopWaveformMonitor() {
    if (this.vizRafId) {
      cancelAnimationFrame(this.vizRafId)
      this.vizRafId = null
    }
    this.vizAnalyser = null
    this.vizBuffer = null
    if (this.vizAudioCtx) {
      this.vizAudioCtx.close().catch(() => {})
      this.vizAudioCtx = null
    }
  }

  async stopAndTranscribe() {
    if (!this.isRecording) return []
    this.isRecording = false
    this.metronome.stop()
    this.stopWaveformMonitor()

    if (this.inCountIn || !this.mediaRecorder || this.mediaRecorder.state === 'inactive') {
      this.cleanupMedia()
      return []
    }

    const audioBlob = await new Promise((resolve) => {
      this.mediaRecorder.onstop = () => {
        resolve(new Blob(this.audioChunks, { type: this.mediaRecorder.mimeType || 'audio/webm' }))
      }
      this.mediaRecorder.stop()
    })

    this.cleanupMedia()

    if (this.onProgress) this.onProgress(5, 'Decodificando y normalizando audio...')
    const buffer22k = await this.decodeAndResampleTo22050(audioBlob)

    if (this.onProgress) this.onProgress(15, 'Analizando notas y acordes (IA)...')
    const rawNotes = await this.runBasicPitch(buffer22k)
    console.log('[Amanuense] Notas crudas detectadas por Basic Pitch:', rawNotes.length, rawNotes)

    if (this.onProgress) this.onProgress(92, 'Cuantizando ritmos y compases...')
    const events = this.quantizePolyphonicNotes(rawNotes)
    console.log('[Amanuense] Eventos cuantizados:', events.length, events)

    if (this.onProgress) this.onProgress(100, '¡Transcripción completada!')
    if (this.onTranscriptionReady) this.onTranscriptionReady(events)

    return events
  }

  cancel() {
    this.isRecording = false
    this.inCountIn = false
    this.metronome.stop()
    this.stopWaveformMonitor()
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      try { this.mediaRecorder.stop() } catch {}
    }
    this.cleanupMedia()
  }

  cleanupMedia() {
    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach((t) => t.stop())
      this.mediaStream = null
    }
    this.mediaRecorder = null
    this.audioChunks = []
  }

  // Convierte a 22,050 Hz mono y normaliza el volumen para que Basic Pitch escuche bien la guitarra
  async decodeAndResampleTo22050(blob) {
    const arrayBuffer = await blob.arrayBuffer()
    const AudioCtx = window.AudioContext || window.webkitAudioContext
    const tempCtx = new AudioCtx()
    const decoded = await tempCtx.decodeAudioData(arrayBuffer)
    await tempCtx.close()

    const targetRate = 22050
    const length = Math.ceil(decoded.duration * targetRate)
    const offlineCtx = new OfflineAudioContext(1, Math.max(1, length), targetRate)

    const source = offlineCtx.createBufferSource()
    source.buffer = decoded
    source.connect(offlineCtx.destination)
    source.start(0)

    const rendered = await offlineCtx.startRendering()

    // Normalización de pico (sube el volumen si el micrófono grabó bajito)
    const data = rendered.getChannelData(0)
    let peak = 0
    for (let i = 0; i < data.length; i++) {
      const abs = Math.abs(data[i])
      if (abs > peak) peak = abs
    }

    console.log('[Amanuense] Duración grabada:', rendered.duration.toFixed(2) + 's | Pico de volumen:', peak.toFixed(4))

    if (peak > 0.005 && peak < 0.9) {
      const gain = 0.9 / peak
      for (let i = 0; i < data.length; i++) {
        data[i] *= gain
      }
    }

    return rendered
  }

  async runBasicPitch(audioBuffer22k) {
    if (!this.basicPitch) {
      this.basicPitch = new BasicPitch(MODEL_URL)
    }

    const frames = []
    const onsets = []
    const contours = []

    await this.basicPitch.evaluateModel(
      audioBuffer22k,
      (f, o, c) => {
        frames.push(...f)
        onsets.push(...o)
        contours.push(...c)
      },
      (percent) => {
        if (this.onProgress) {
          const scaled = Math.round(15 + percent * 75)
          this.onProgress(scaled, `Transcribiendo guitarra... ${Math.round(percent * 100)}%`)
        }
      }
    )

    // Umbrales calibrados para guitarra acústica/eléctrica por micrófono
    const onsetThreshold = 0.40
    const frameThreshold = 0.25
    const minNoteLengthFrames = 6 // ~70 ms mínimo
    const minFreqHz = 75
    const maxFreqHz = 1400

    const polyNotes = outputToNotesPoly(
      frames,
      onsets,
      onsetThreshold,
      frameThreshold,
      minNoteLengthFrames,
      true,
      maxFreqHz,
      minFreqHz
    )

    const withBends = addPitchBendsToNoteEvents(contours, polyNotes)
    return noteFramesToTime(withBends)
  }

  quantizePolyphonicNotes(rawNotes) {
    if (!rawNotes || rawNotes.length === 0) return []

    const secPerQuarter = 60 / this.bpm
    const q = this.quantizeBeats

    const filtered = rawNotes
      .filter((n) => n.amplitude >= 0.15 && n.durationSeconds >= 0.07)
      .sort((a, b) => a.startTimeSeconds - b.startTimeSeconds)

    if (filtered.length === 0) return []

    const chordWindowSec = 0.065
    const groups = []

    filtered.forEach((n) => {
      const midi = Math.round(n.pitchMidi) + this.octaveOffset
      const lastGroup = groups[groups.length - 1]

      if (lastGroup && n.startTimeSeconds - lastGroup.startSec <= chordWindowSec) {
        if (!lastGroup.midis.includes(midi)) {
          lastGroup.midis.push(midi)
        }
        lastGroup.durationSec = Math.max(lastGroup.durationSec, n.durationSeconds)
      } else {
        groups.push({
          startSec: n.startTimeSeconds,
          durationSec: n.durationSeconds,
          midis: [midi],
        })
      }
    })

    const events = []
    let cursorBeat = 0

    groups.forEach((g, idx) => {
      const startBeat = Math.max(cursorBeat, Math.round((g.startSec / secPerQuarter) / q) * q)

      const gapBeats = startBeat - cursorBeat
      if (gapBeats >= q) {
        events.push({
          isRest: true,
          midis: [],
          beats: gapBeats,
        })
        cursorBeat = startBeat
      }

      let rawDurBeats = g.durationSec / secPerQuarter
      const nextGroup = groups[idx + 1]
      if (nextGroup) {
        const nextStartBeat = Math.round((nextGroup.startSec / secPerQuarter) / q) * q
        const maxAvailable = nextStartBeat - cursorBeat
        if (maxAvailable >= q) {
          rawDurBeats = Math.min(rawDurBeats, maxAvailable)
        }
      }

      let durBeats = Math.max(q, Math.round(rawDurBeats / q) * q)
      durBeats = Math.min(durBeats, 4)

      g.midis.sort((a, b) => a - b)

      events.push({
        isRest: false,
        midis: g.midis,
        beats: durBeats,
      })

      cursorBeat += durBeats
    })

    return events
  }
}