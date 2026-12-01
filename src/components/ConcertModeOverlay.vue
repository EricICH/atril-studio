<script setup>
import { ref, computed, onMounted, onUnmounted, watch, nextTick } from 'vue'
import {
  Maximize2, Minimize2, Mic, Square, CheckCircle2,
  AlertTriangle, XCircle, RotateCcw, Sliders
} from 'lucide-vue-next'
import { ScoreFollowerEngine } from '../core/concert/ScoreFollowerEngine'
import ScoreViewer from './ScoreViewer.vue'

const props = defineProps({
  score: { type: Object, required: true },
})

const emit = defineEmits(['close'])

const rootEl = ref(null)
const scrollArea = ref(null)
const follower = new ScoreFollowerEngine()

// Estados
const isRunning = ref(false)
const evaluationMode = ref(false) // false = Concierto limpio, true = Ensayo con semáforo
const sensitivity = ref(0.55)
const signalLevel = ref(0)
const activePos = ref(null)
const micError = ref('')

// Mapa de evaluación: { "measureIdx-eventIdx": "correct" | "warning" | "error" }
const evaluationMap = ref({})

// Auto-ocultar barra superior en modo concierto
const showControls = ref(true)
let hideTimer = null

const stats = computed(() => {
  const values = Object.values(evaluationMap.value)
  const correct = values.filter((v) => v === 'correct').length
  const warning = values.filter((v) => v === 'warning').length
  const error = values.filter((v) => v === 'error').length
  const total = values.length
  const accuracy = total > 0 ? Math.round(((correct + warning * 0.5) / total) * 100) : 0
  return { correct, warning, error, total, accuracy }
})

function wakeControls() {
  showControls.value = true
  clearTimeout(hideTimer)
  if (isRunning.value) {
    hideTimer = setTimeout(() => {
      showControls.value = false
    }, 3000)
  }
}

async function enterFullscreen() {
  try {
    if (rootEl.value && !document.fullscreenElement) {
      await rootEl.value.requestFullscreen()
    }
  } catch {
    // Algunos navegadores móviles usan el overlay fijo a 100vh si bloquean Fullscreen API
  }
}

async function exitAndClose() {
  stopFollowing()
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen()
    }
  } catch {}
  emit('close')
}

async function toggleFollowing() {
  micError.value = ''
  if (isRunning.value) {
    stopFollowing()
    return
  }

  evaluationMap.value = {}
  follower.setSensitivity(sensitivity.value)

  try {
    isRunning.value = true
    wakeControls()

    await follower.start(props.score, activePos.value?.measureIdx || 0, {
      evaluationMode: evaluationMode.value,
      onPositionChange: (pos) => {
        activePos.value = pos
        autoScrollToMeasure(pos.measureIdx)
      },
      onSignalLevel: (pct) => {
        signalLevel.value = pct
      },
      onEventEvaluated: ({ measureIdx, eventIdx, status }) => {
        evaluationMap.value[`${measureIdx}-${eventIdx}`] = status
      },
      onFinish: () => {
        isRunning.value = false
        showControls.value = true
      },
    })
  } catch {
    isRunning.value = false
    micError.value = 'No se pudo acceder al micrófono para el seguimiento en vivo.'
  }
}

function stopFollowing() {
  follower.stop()
  isRunning.value = false
  signalLevel.value = 0
  showControls.value = true
  clearTimeout(hideTimer)
}

function resetRun() {
  stopFollowing()
  evaluationMap.value = {}
  activePos.value = { measureIdx: 0, eventIdx: 0 }
  if (scrollArea.value) scrollArea.value.scrollTo({ top: 0, behavior: 'smooth' })
}

// Paso de página / desplazamiento automático cuando el cursor se acerca al borde inferior
function autoScrollToMeasure(measureIdx) {
  nextTick(() => {
    if (!scrollArea.value) return
    const target = scrollArea.value.querySelector(`[data-measure-idx="${measureIdx}"]`)
    if (!target) return

    const containerRect = scrollArea.value.getBoundingClientRect()
    const targetRect = target.getBoundingClientRect()

    // Si el compás activo está en el último 30% de la pantalla, avanza la vista suavemente
    if (targetRect.bottom > containerRect.bottom - containerRect.height * 0.28 || targetRect.top < containerRect.top + 40) {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  })
}

watch(sensitivity, (val) => {
  follower.setSensitivity(val)
})

onMounted(() => {
  enterFullscreen()
})

onUnmounted(() => {
  stopFollowing()
})
</script>

<template>
  <div
    ref="rootEl"
    @mousemove="wakeControls"
    @touchstart="wakeControls"
    class="fixed inset-0 z-50 bg-white flex flex-col overflow-hidden select-none"
  >
    <!-- Barra superior flotante (se oculta sola mientras tocas) -->
    <header
      class="fixed top-0 inset-x-0 z-20 transition-all duration-300 bg-slate-950/90 backdrop-blur-md text-white border-b border-slate-800 px-4 py-2.5 flex flex-wrap items-center justify-between gap-3"
      :class="showControls ? 'translate-y-0 opacity-100' : '-translate-y-full opacity-0 pointer-events-none'"
    >
      <div class="flex items-center gap-3">
        <div>
          <h2 class="text-sm font-bold leading-tight">{{ score.title || 'Sin título' }}</h2>
          <p class="text-[11px] text-slate-400">
            {{ evaluationMode ? 'Modo Ensayo (Evaluación en vivo)' : 'Modo Concierto (Paso de página automático)' }}
          </p>
        </div>

        <!-- Selector Concierto vs Ensayo -->
        <div class="flex items-center bg-slate-900 rounded-lg p-0.5 border border-slate-800 text-xs">
          <button
            @click="evaluationMode = false"
            :disabled="isRunning"
            class="px-2.5 py-1 rounded-md font-semibold cursor-pointer transition-colors"
            :class="!evaluationMode ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-white'"
          >
            Concierto
          </button>
          <button
            @click="evaluationMode = true"
            :disabled="isRunning"
            class="px-2.5 py-1 rounded-md font-semibold cursor-pointer transition-colors"
            :class="evaluationMode ? 'bg-emerald-600 text-white' : 'text-slate-400 hover:text-white'"
          >
            Ensayo / Evaluar
          </button>
        </div>
      </div>

      <!-- Controles de seguimiento -->
      <div class="flex flex-wrap items-center gap-2.5 text-xs">
        <!-- Nivel de micrófono -->
        <div v-if="isRunning" class="flex items-center gap-1.5 px-2 py-1 rounded-lg bg-slate-900 border border-slate-800">
          <div class="w-14 h-1.5 rounded-full bg-slate-800 overflow-hidden">
            <div class="h-full bg-emerald-400 transition-all duration-75" :style="{ width: `${signalLevel}%` }" />
          </div>
          <span class="font-mono text-[11px] text-emerald-300">{{ signalLevel }}%</span>
        </div>

        <!-- Sensibilidad -->
        <label class="flex items-center gap-1.5 text-slate-300" title="Sensibilidad del micrófono">
          <Sliders class="w-3.5 h-3.5 text-slate-400" />
          <input
            v-model.number="sensitivity"
            type="range"
            min="0.30"
            max="0.80"
            step="0.05"
            class="w-20 accent-indigo-500"
          />
        </label>

        <button
          @click="toggleFollowing"
          class="px-3.5 py-1.5 rounded-xl font-semibold flex items-center gap-1.5 cursor-pointer"
          :class="isRunning ? 'bg-rose-600 hover:bg-rose-500 text-white' : 'bg-emerald-600 hover:bg-emerald-500 text-white'"
        >
          <component :is="isRunning ? Square : Mic" class="w-3.5 h-3.5" />
          <span>{{ isRunning ? 'Detener' : 'Iniciar Seguimiento' }}</span>
        </button>

        <button
          @click="resetRun"
          title="Volver al inicio"
          class="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
        >
          <RotateCcw class="w-4 h-4" />
        </button>

        <button
          @click="exitAndClose"
          class="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold flex items-center gap-1 cursor-pointer"
        >
          <Minimize2 class="w-3.5 h-3.5" />
          <span>Salir</span>
        </button>
      </div>
    </header>

    <!-- Barra de estadísticas en vivo (solo en Modo Ensayo / Evaluación) -->
    <div
      v-if="evaluationMode && stats.total > 0"
      class="fixed bottom-4 right-4 z-20 rounded-2xl bg-slate-950/90 backdrop-blur-md text-white border border-slate-800 px-4 py-2.5 flex items-center gap-4 text-xs shadow-xl"
    >
      <div class="font-bold text-base text-indigo-300">{{ stats.accuracy }}%</div>
      <div class="flex items-center gap-1 text-emerald-400">
        <CheckCircle2 class="w-3.5 h-3.5" /> {{ stats.correct }}
      </div>
      <div class="flex items-center gap-1 text-amber-400">
        <AlertTriangle class="w-3.5 h-3.5" /> {{ stats.warning }}
      </div>
      <div class="flex items-center gap-1 text-rose-400">
        <XCircle class="w-3.5 h-3.5" /> {{ stats.error }}
      </div>
    </div>

    <p v-if="micError" class="mt-16 mx-4 text-xs text-rose-700 bg-rose-100 border border-rose-300 rounded-lg p-2.5">
      {{ micError }}
    </p>

    <!-- Lienzo principal de partitura a pantalla completa -->
    <div ref="scrollArea" class="flex-1 overflow-y-auto pt-16 pb-24 px-4 sm:px-8 bg-white">
      <div class="max-w-5xl mx-auto">
        <ScoreViewer
          :score="score"
          :active-pos="activePos"
          :evaluation-map="evaluationMode ? evaluationMap : {}"
          paper-theme="light"
          @select-event="(pos) => { activePos = pos; if (isRunning) follower.jumpTo(pos.measureIdx, pos.eventIdx) }"
        />
      </div>
    </div>
  </div>
</template>