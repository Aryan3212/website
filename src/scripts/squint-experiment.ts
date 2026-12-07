import type { FaceLandmarker, NormalizedLandmark } from '@mediapipe/tasks-vision'

declare global {
	interface Window {
		__squintExperimentSetup?: boolean
	}
}

const MEDIAPIPE_WASM_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.3.0/wasm'
const FACE_LANDMARKER_MODEL_URL =
	'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task'

const MIN_INFER_INTERVAL_MS = 26
const GLASSES_REVEAL_DELAY_MS = 5000
const POV_RAMP_START_MS = 360
const POV_ANIMATION_END_MS = 1180

const TAU_FOCUS_IN_MS = 40
const TAU_RELAX_OUT_MS = 110

/**
 * Personal baseline: a couple of settling frames, then a short burst from whatever
 * face is in view. They do not have to stare at the screen. Saved in localStorage
 * and reused on later visits. It does not chase later frames.
 */
const CALIBRATION_STORAGE_KEY = 'squint-baseline-v1'
const CALIBRATION_WARMUP = 2
const CALIBRATION_FRAMES = 8

/**
 * A cue of 1.0 on a channel means "a bit" of that movement, measured from this
 * person's frozen baseline. The gesture is all three at once: eyes a little
 * smaller, head a little closer, cheekbones a little higher. One channel alone
 * cannot reach SQUINT_TRIGGER_SCORE.
 */
const SQUINT_TRIGGER_SCORE = 0.96
const SQUINT_PREVIEW_START = 0.52
const SQUINT_HOLD_MS = 280
const CUE_SPREAD_MULTIPLIER = 2

/** Eye aperture shrink that counts as "a bit smaller" (fraction of their open eye). */
const EYE_NARROW_FRACTION = 0.11
/** MediaPipe eyeSquint rise that counts as "a bit smaller". */
const EYE_SQUINT_MIN = 0.1
/** Face-size growth that counts as leaning "a bit" closer. */
const HEAD_CLOSER_FRACTION = 0.06
/** Cheek-squint blendshape rise that counts as cheekbones "a bit" higher. */
const CHEEK_MIN_DELTA = 0.08
/** Cheekbone lift, as a fraction of face width, that counts as "a bit" higher. */
const LIFT_MIN_DELTA = 0.007

const EYE_WEIGHT = 0.34
const HEAD_WEIGHT = 0.33
const CHEEK_WEIGHT = 0.33

/** Full closure is a blink, not "eyes a bit smaller". */
const BLINK_GATE = 0.55
const BLINK_EAR_FRACTION = 0.5

const FOREHEAD_INDEX = 10
const CHIN_INDEX = 152
const FACE_RIGHT_INDEX = 234
const FACE_LEFT_INDEX = 454
const NOSE_BRIDGE_INDEX = 168

// Zygomatic cheekbone clusters.
const RIGHT_CHEEKBONE = [116, 123, 147, 187, 205, 50] as const
const LEFT_CHEEKBONE = [345, 352, 376, 411, 425, 280] as const

const RIGHT_EYE_OUTER = 33
const RIGHT_EYE_INNER = 133
const RIGHT_EYE_UPPER = [160, 159, 158] as const
const RIGHT_EYE_LOWER = [144, 145, 153] as const
const LEFT_EYE_OUTER = 263
const LEFT_EYE_INNER = 362
const LEFT_EYE_UPPER = [387, 386, 385] as const
const LEFT_EYE_LOWER = [373, 374, 380] as const

type HudDotState = 'loading' | 'tracking' | 'squinting' | 'no-face' | 'off'
type LockReason = 'squint' | 'glasses'

type Features = {
	/** MediaPipe cheekSquint. Rises when the cheekbones bunch up. */
	cheek: number
	/** Geometric cheekbone height, as a fraction of face width. */
	lift: number
	/** Eye aspect ratio. Smaller means the eyes are more closed. */
	eyes: number
	/** MediaPipe eyeSquint. Rises when the eyes narrow without a full blink. */
	eyeSquint: number
	blink: number
	/** Inner-eye distance in the frame. Larger means the head is closer. */
	near: number
}

type Stat = { mean: number; spread: number }

type Calibration = {
	cheek: Stat
	lift: Stat
	eyes: Stat
	eyeSquint: Stat
	near: Stat
}

type SquintScore = {
	score: number
	eyeCue: number
	headCue: number
	cheekCue: number
}

interface SquintController {
	teardown: () => void
}

let activeController: SquintController | null = null

function clamp(value: number, min: number, max: number): number {
	return value < min ? min : value > max ? max : value
}

function smoothstep(edge0: number, edge1: number, x: number): number {
	const t = clamp((x - edge0) / (edge1 - edge0), 0, 1)
	return t * t * (3 - 2 * t)
}

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b)
	const mid = sorted.length >> 1
	return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/** Median + MAD: robust to a twitch sneaking into the baseline. */
function robustStat(values: number[]): Stat {
	const m = median(values)
	const mad = median(values.map((v) => Math.abs(v - m)))
	return { mean: m, spread: mad * 1.4826 }
}

type Vec3 = { x: number; y: number; z: number }

function vec(a: NormalizedLandmark, b: NormalizedLandmark): Vec3 {
	return { x: b.x - a.x, y: b.y - a.y, z: (b.z - a.z) * 0.7 }
}

function dot(a: Vec3, b: Vec3): number {
	return a.x * b.x + a.y * b.y + a.z * b.z
}

function norm(v: Vec3): Vec3 | null {
	const length = Math.hypot(v.x, v.y, v.z)
	if (length <= 1e-6) return null
	return { x: v.x / length, y: v.y / length, z: v.z / length }
}

/**
 * How high the cheekbones sit, in a frame built from the forehead, chin, and
 * jaw width. Squinting bunches the zygomatic bones upward; eyelids are not read.
 * Returned as a fraction of face width so distance-to-camera doesn't matter.
 */
function computeCheekLift(landmarks: NormalizedLandmark[]): number | null {
	const forehead = landmarks[FOREHEAD_INDEX]
	const chin = landmarks[CHIN_INDEX]
	const faceRight = landmarks[FACE_RIGHT_INDEX]
	const faceLeft = landmarks[FACE_LEFT_INDEX]
	const origin = landmarks[NOSE_BRIDGE_INDEX]
	if (!forehead || !chin || !faceRight || !faceLeft || !origin) return null

	const xAxis = norm(vec(faceRight, faceLeft))
	if (!xAxis) return null

	const upRaw = vec(chin, forehead)
	const alongX = dot(upRaw, xAxis)
	const yAxis = norm({
		x: upRaw.x - xAxis.x * alongX,
		y: upRaw.y - xAxis.y * alongX,
		z: upRaw.z - xAxis.z * alongX
	})
	if (!yAxis) return null

	const faceWidth = Math.hypot(
		faceLeft.x - faceRight.x,
		faceLeft.y - faceRight.y,
		(faceLeft.z - faceRight.z) * 0.7
	)
	if (faceWidth <= 1e-5) return null

	let sum = 0
	let count = 0
	for (const index of [...RIGHT_CHEEKBONE, ...LEFT_CHEEKBONE]) {
		const point = landmarks[index]
		if (!point) return null
		const fromBridge = vec(origin, point)
		sum += dot(fromBridge, yAxis) / faceWidth
		count += 1
	}

	return sum / count
}

function dist2(a: NormalizedLandmark, b: NormalizedLandmark): number {
	return Math.hypot(a.x - b.x, a.y - b.y)
}

/** Visible eye opening. Independent of how close the head is. */
function eyeAperture(
	landmarks: NormalizedLandmark[],
	outerIndex: number,
	innerIndex: number,
	upper: readonly number[],
	lower: readonly number[]
): number | null {
	const outer = landmarks[outerIndex]
	const inner = landmarks[innerIndex]
	const lids = [...upper, ...lower].map((index) => landmarks[index])
	if (!outer || !inner || lids.some((point) => !point)) return null

	const width = dist2(outer, inner)
	if (width <= 1e-5) return null

	let opening = 0
	for (let i = 0; i < upper.length; i += 1) {
		const top = landmarks[upper[i]]
		const bottom = landmarks[lower[i]]
		if (!top || !bottom) return null
		opening += dist2(top, bottom)
	}
	return opening / upper.length / width
}

function extractFeatures(
	categories: ReadonlyArray<{ categoryName: string; score: number }>,
	landmarks: NormalizedLandmark[]
): Features | null {
	const lift = computeCheekLift(landmarks)
	const rightEye = eyeAperture(
		landmarks,
		RIGHT_EYE_OUTER,
		RIGHT_EYE_INNER,
		RIGHT_EYE_UPPER,
		RIGHT_EYE_LOWER
	)
	const leftEye = eyeAperture(
		landmarks,
		LEFT_EYE_OUTER,
		LEFT_EYE_INNER,
		LEFT_EYE_UPPER,
		LEFT_EYE_LOWER
	)
	const rightInner = landmarks[RIGHT_EYE_INNER]
	const leftInner = landmarks[LEFT_EYE_INNER]
	if (lift === null || rightEye === null || leftEye === null || !rightInner || !leftInner) {
		return null
	}

	const scores: Record<string, number> = {}
	for (const cat of categories) scores[cat.categoryName] = cat.score
	const avg = (left: string, right: string) => ((scores[left] ?? 0) + (scores[right] ?? 0)) * 0.5

	return {
		cheek: avg('cheekSquintLeft', 'cheekSquintRight'),
		lift,
		eyes: (leftEye + rightEye) * 0.5,
		eyeSquint: avg('eyeSquintLeft', 'eyeSquintRight'),
		blink: avg('eyeBlinkLeft', 'eyeBlinkRight'),
		near: dist2(rightInner, leftInner)
	}
}

function buildCalibration(samples: Features[]): Calibration {
	return {
		cheek: robustStat(samples.map((s) => s.cheek)),
		lift: robustStat(samples.map((s) => s.lift)),
		eyes: robustStat(samples.map((s) => s.eyes)),
		eyeSquint: robustStat(samples.map((s) => s.eyeSquint)),
		near: robustStat(samples.map((s) => s.near))
	}
}

function isStat(value: unknown): value is Stat {
	if (!value || typeof value !== 'object') return false
	const stat = value as Stat
	return Number.isFinite(stat.mean) && Number.isFinite(stat.spread)
}

function isCalibration(value: unknown): value is Calibration {
	if (!value || typeof value !== 'object') return false
	const cal = value as Calibration
	return (
		isStat(cal.cheek) &&
		isStat(cal.lift) &&
		isStat(cal.eyes) &&
		isStat(cal.eyeSquint) &&
		isStat(cal.near)
	)
}

function loadStoredCalibration(): Calibration | null {
	try {
		const raw = localStorage.getItem(CALIBRATION_STORAGE_KEY)
		if (!raw) return null
		const parsed: unknown = JSON.parse(raw)
		return isCalibration(parsed) ? parsed : null
	} catch {
		return null
	}
}

function saveStoredCalibration(cal: Calibration) {
	try {
		localStorage.setItem(CALIBRATION_STORAGE_KEY, JSON.stringify(cal))
	} catch {
		// Private mode and full storage can reject the write. The visit still works.
	}
}

function clearStoredCalibration() {
	try {
		localStorage.removeItem(CALIBRATION_STORAGE_KEY)
	} catch {
		// Ignore storage failures.
	}
}

/** 1.0 means "a bit" of this movement. Extra effort tops out instead of running away. */
function slight(delta: number, spread: number, minDelta: number): number {
	return clamp(delta / Math.max(CUE_SPREAD_MULTIPLIER * spread, minDelta), 0, 1.35)
}

function scoreSquint(f: Features, cal: Calibration): SquintScore {
	const eyeFromLids = slight(
		cal.eyes.mean - f.eyes,
		cal.eyes.spread,
		Math.max(cal.eyes.mean * EYE_NARROW_FRACTION, 0.012)
	)
	const eyeFromModel = slight(f.eyeSquint - cal.eyeSquint.mean, cal.eyeSquint.spread, EYE_SQUINT_MIN)
	const eyeCue = Math.max(eyeFromLids, eyeFromModel)

	const headCue = slight(
		f.near - cal.near.mean,
		cal.near.spread,
		Math.max(cal.near.mean * HEAD_CLOSER_FRACTION, 0.004)
	)

	const cheekFromModel = slight(f.cheek - cal.cheek.mean, cal.cheek.spread, CHEEK_MIN_DELTA)
	const cheekFromBones = slight(f.lift - cal.lift.mean, cal.lift.spread, LIFT_MIN_DELTA)
	const cheekCue = Math.max(cheekFromModel, cheekFromBones)

	const score = EYE_WEIGHT * eyeCue + HEAD_WEIGHT * headCue + CHEEK_WEIGHT * cheekCue
	return { score, eyeCue, headCue, cheekCue }
}

function mountSquintExperiment(root: HTMLElement): SquintController {
	const video = document.querySelector<HTMLVideoElement>('[data-squint-video]')
	const wearBtn = document.querySelector<HTMLButtonElement>('[data-wear-glasses-btn]')
	const removeBtn = document.querySelector<HTMLButtonElement>('[data-remove-glasses-btn]')
	const removeLabelEl = document.querySelector<HTMLElement>('[data-remove-label]')
	const povOverlay = document.querySelector<HTMLElement>('[data-glasses-pov-overlay]')
	const dotEl = document.querySelector<HTMLElement>('[data-squint-dot]')
	const statusEl = document.querySelector<HTMLElement>('[data-squint-status]')
	const meterEl = document.querySelector<HTMLElement>('[data-squint-meter]')
	const meterTrackEl = document.querySelector<HTMLElement>('[data-squint-meter-track]')
	const retryBtn = document.querySelector<HTMLButtonElement>('[data-squint-retry]')

	// Add ?debug to the URL to see live per-face scores while tuning
	const debugEl = new URLSearchParams(window.location.search).has('debug')
		? document.createElement('pre')
		: null
	if (debugEl) {
		debugEl.className =
			'fixed bottom-14 left-4 z-[76] rounded border border-stone-900 bg-white/95 p-2 font-mono text-[10px] leading-4 text-stone-900'
		document.body.appendChild(debugEl)
	}

	let sessionId = 0
	let disposed = false
	let lockReason: LockReason | null = null
	let isAnimatingGlasses = false
	let webcamReady = false

	let mediaStream: MediaStream | null = null
	let faceLandmarker: FaceLandmarker | null = null
	let rafId: number | null = null
	let revealTimer: number | null = null
	let rampTimer: number | null = null
	let animEndTimer: number | null = null

	let lastVideoTime = -1
	let lastInferTime = 0
	let lastFrameTime = 0

	// Progressive clarity state (0.0 = pure Lo-Fi, 1.0 = pure Hi-Fi)
	let targetClarity = 0
	let displayClarity = 0
	let lastAppliedClarity = -1
	let lastAppliedState = ''
	let lastAppliedFidelity = ''
	let lastHudMessage = ''
	let lastHudDot: HudDotState | '' = ''

	// Reuse the last baseline for this browser. Reset clears it and learns again.
	let calibration: Calibration | null = loadStoredCalibration()
	let calibrationSamples: Features[] = []
	let calibrationWarmup = CALIBRATION_WARMUP
	let holdStart = 0
	let smoothFeatures: Features | null = null

	const applyVisualState = (force = false) => {
		const rounded = Math.round(displayClarity * 1000) / 1000
		const state = rounded <= 0.01 ? 'lofi' : rounded >= 0.985 ? 'hifi' : 'blending'
		const fidelity = rounded >= 0.5 ? 'hifi' : 'lofi'

		if (force || Math.abs(rounded - lastAppliedClarity) >= 0.002) {
			root.style.setProperty('--clarity', rounded.toFixed(3))
			lastAppliedClarity = rounded
		}
		if (force || state !== lastAppliedState) {
			root.dataset.state = state
			lastAppliedState = state
		}
		if (force || fidelity !== lastAppliedFidelity) {
			root.dataset.fidelity = fidelity
			lastAppliedFidelity = fidelity
		}

		if (meterEl && lockReason === null && calibration) {
			meterEl.style.width = `${Math.round(clamp(displayClarity, 0, 1) * 100)}%`
		}
	}

	const updateLockUi = () => {
		root.dataset.glassesWorn = String(lockReason !== null)
		root.dataset.lockReason = lockReason ?? ''
		if (removeLabelEl) {
			removeLabelEl.textContent =
				lockReason === 'squint' ? 'Squint locked · reset' : 'Glasses on · Take off'
		}
	}

	const setHud = (
		dotState: HudDotState,
		message: string,
		options?: { showRetry?: boolean; showMeter?: boolean }
	) => {
		if (dotEl && dotState !== lastHudDot) {
			dotEl.dataset.state = dotState
			lastHudDot = dotState
		}
		if (statusEl && message !== lastHudMessage) {
			statusEl.textContent = message
			lastHudMessage = message
		}
		if (retryBtn && options && 'showRetry' in options) {
			retryBtn.classList.toggle('hidden', !options.showRetry)
		}
		if (meterTrackEl && options && 'showMeter' in options) {
			meterTrackEl.classList.toggle('hidden', options.showMeter === false)
		}
	}

	const renderDebug = (f: Features | null, s: SquintScore | null, note = '') => {
		if (!debugEl) return
		if (!f) {
			debugEl.textContent = `no face ${note}`
			return
		}
		const cal = calibration
		const nearDelta = cal ? (f.near - cal.near.mean) / Math.max(cal.near.mean, 1e-5) : 0
		const eyeDelta = cal ? (cal.eyes.mean - f.eyes) / Math.max(cal.eyes.mean, 1e-5) : 0
		debugEl.textContent = [
			cal ? 'baseline frozen' : `calibrating ${calibrationSamples.length}/${CALIBRATION_FRAMES}`,
			`eyes  ${(eyeDelta * 100).toFixed(1)}% smaller${cal ? `  squint ${f.eyeSquint.toFixed(3)}` : ''}`,
			`head  ${(nearDelta * 100).toFixed(1)}% closer`,
			`cheeks ${f.cheek.toFixed(3)}${cal ? `  Δ${(f.cheek - cal.cheek.mean).toFixed(3)}` : ''}  bones Δ${cal ? (f.lift - cal.lift.mean).toFixed(4) : '—'}`,
			s
				? `eye ${s.eyeCue.toFixed(2)}  head ${s.headCue.toFixed(2)}  cheek ${s.cheekCue.toFixed(2)}  score ${s.score.toFixed(2)}`
				: '',
			note
		]
			.filter(Boolean)
			.join('\n')
	}

	const resetTransientTracking = () => {
		holdStart = 0
		lastVideoTime = -1
		lastInferTime = 0
	}

	const stopWebcam = () => {
		sessionId += 1
		webcamReady = false
		if (mediaStream) {
			mediaStream.getTracks().forEach((track) => track.stop())
			mediaStream = null
		}
		if (video) {
			try {
				video.pause()
			} catch {
				// Ignore pause errors on detached video elements
			}
			video.srcObject = null
		}
	}

	const stopAnimLoop = () => {
		if (rafId !== null) {
			window.cancelAnimationFrame(rafId)
			rafId = null
		}
		lastFrameTime = 0
	}

	const loadLandmarker = async (): Promise<FaceLandmarker> => {
		if (faceLandmarker) return faceLandmarker

		const { FilesetResolver, FaceLandmarker: FaceLandmarkerCtor } =
			await import('@mediapipe/tasks-vision')
		const vision = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_URL)

		try {
			return await FaceLandmarkerCtor.createFromOptions(vision, {
				baseOptions: {
					modelAssetPath: FACE_LANDMARKER_MODEL_URL,
					delegate: 'GPU'
				},
				runningMode: 'VIDEO',
				outputFaceBlendshapes: true,
				numFaces: 1
			})
		} catch {
			return await FaceLandmarkerCtor.createFromOptions(vision, {
				baseOptions: {
					modelAssetPath: FACE_LANDMARKER_MODEL_URL,
					delegate: 'CPU'
				},
				runningMode: 'VIDEO',
				outputFaceBlendshapes: true,
				numFaces: 1
			})
		}
	}

	let ensureAnimLoop: () => void = () => {}

	const lockHiFi = (reason: LockReason) => {
		lockReason = reason
		holdStart = 0
		targetClarity = 1
		stopWebcam()
		updateLockUi()
		applyVisualState(true)
		ensureAnimLoop()
	}

	const runInference = (now: number) => {
		if (!webcamReady || lockReason !== null || isAnimatingGlasses || document.hidden) return
		if (!video || !faceLandmarker || video.readyState < 2) return
		if (video.currentTime === lastVideoTime || now - lastInferTime < MIN_INFER_INTERVAL_MS) return

		lastVideoTime = video.currentTime
		lastInferTime = now

		let results
		try {
			results = faceLandmarker.detectForVideo(video, now)
		} catch {
			return
		}

		const categories = results.faceBlendshapes?.[0]?.categories
		const landmarks = results.faceLandmarks?.[0]
		const features = categories && landmarks ? extractFeatures(categories, landmarks) : null

		if (!features) {
			holdStart = 0
			targetClarity = 0
			setHud('no-face', 'move face into view', { showRetry: false, showMeter: true })
			renderDebug(null, null)
			return
		}

		// 1. Grab a short baseline from whatever face is in frame. Gaze can be off.
		if (!calibration) {
			targetClarity = 0
			if (calibrationWarmup > 0) {
				calibrationWarmup -= 1
			} else {
				calibrationSamples.push(features)
			}
			if (meterEl) {
				const progress = calibrationSamples.length / CALIBRATION_FRAMES
				meterEl.style.width = `${Math.round(progress * 100)}%`
			}
			setHud('loading', 'learning your face…', {
				showRetry: false,
				showMeter: true
			})
			if (calibrationSamples.length >= CALIBRATION_FRAMES) {
				calibration = buildCalibration(calibrationSamples)
				saveStoredCalibration(calibration)
				smoothFeatures = { ...features }
				calibrationSamples = []
				if (meterEl) meterEl.style.width = '0%'
				setHud('tracking', 'squint a little harder to focus', {
					showRetry: false,
					showMeter: true
				})
			}
			renderDebug(features, null)
			return
		}

		// A full blink is not "eyes a bit smaller". Leave the current clarity alone.
		if (
			features.blink >= BLINK_GATE ||
			features.eyes < calibration.eyes.mean * BLINK_EAR_FRACTION
		) {
			renderDebug(features, scoreSquint(smoothFeatures ?? features, calibration), 'blink')
			return
		}

		// Short smoothing so one noisy frame can't cross the line. The baseline
		// itself stays at the calibration median and is never updated again.
		const prev = smoothFeatures ?? features
		const blend = (current: number, next: number) => current + (next - current) * 0.5
		const smoothed: Features = {
			cheek: blend(prev.cheek, features.cheek),
			lift: blend(prev.lift, features.lift),
			eyes: blend(prev.eyes, features.eyes),
			eyeSquint: blend(prev.eyeSquint, features.eyeSquint),
			blink: features.blink,
			near: blend(prev.near, features.near)
		}
		smoothFeatures = smoothed
		const s = scoreSquint(smoothed, calibration)

		// 2. One slight squint, held briefly, locks hi-fi for the rest of the visit.
		if (s.score >= SQUINT_TRIGGER_SCORE) {
			if (!holdStart) holdStart = now
			if (now - holdStart >= SQUINT_HOLD_MS) {
				renderDebug(smoothed, s, 'LOCKED')
				lockHiFi('squint')
				return
			}
		} else {
			holdStart = 0
		}

		const holdProgress = holdStart ? clamp((now - holdStart) / SQUINT_HOLD_MS, 0, 1) : 0
		targetClarity = clamp(
			smoothstep(SQUINT_PREVIEW_START, SQUINT_TRIGGER_SCORE, s.score) * 0.8 + holdProgress * 0.2,
			0,
			1
		)

		if (holdStart) {
			setHud('squinting', 'hold it…', { showRetry: false, showMeter: true })
		} else if (targetClarity > 0.08) {
			setHud('squinting', 'a little more…', { showRetry: false, showMeter: true })
		} else {
			setHud('tracking', 'squint a little harder to focus', { showRetry: false, showMeter: true })
		}
		renderDebug(smoothed, s)
	}

	const animTick = (now: number) => {
		if (disposed) {
			rafId = null
			return
		}

		const dt = lastFrameTime > 0 ? Math.min(64, Math.max(1, now - lastFrameTime)) : 16.67
		lastFrameTime = now

		runInference(now)

		// Frame-rate-independent exponential clarity interpolation (same feel on 60Hz & 120Hz)
		const diff = targetClarity - displayClarity
		if (Math.abs(diff) > 0.001) {
			const tau = diff > 0 ? TAU_FOCUS_IN_MS : TAU_RELAX_OUT_MS
			displayClarity = clamp(displayClarity + diff * (1 - Math.exp(-dt / tau)), 0, 1)
			if (Math.abs(targetClarity - displayClarity) < 0.002) {
				displayClarity = targetClarity
			}
			applyVisualState()
		}

		const needsMoreFrames =
			webcamReady || isAnimatingGlasses || Math.abs(targetClarity - displayClarity) > 0.001
		if (needsMoreFrames) {
			rafId = window.requestAnimationFrame(animTick)
		} else {
			rafId = null
			lastFrameTime = 0
		}
	}

	ensureAnimLoop = () => {
		if (disposed || rafId !== null) return
		lastFrameTime = 0
		rafId = window.requestAnimationFrame(animTick)
	}

	const startWebcamSquintDetection = async () => {
		if (disposed || lockReason !== null) return

		stopWebcam()
		resetTransientTracking()
		const mySession = sessionId

		if (!navigator.mediaDevices?.getUserMedia || !video) {
			setHud('off', 'no webcam — use glasses ↗', { showRetry: false, showMeter: false })
			return
		}

		setHud('loading', 'requesting webcam...', { showRetry: false, showMeter: false })

		let stream: MediaStream
		try {
			stream = await navigator.mediaDevices.getUserMedia({
				video: {
					facingMode: 'user',
					width: { ideal: 320 },
					height: { ideal: 240 },
					frameRate: { ideal: 30, max: 30 }
				},
				audio: false
			})
		} catch {
			if (disposed || mySession !== sessionId) return
			setHud('off', 'camera off — use glasses ↗', { showRetry: true, showMeter: false })
			return
		}

		if (disposed || mySession !== sessionId || lockReason !== null) {
			stream.getTracks().forEach((track) => track.stop())
			return
		}

		mediaStream = stream
		video.srcObject = stream
		try {
			await video.play()
		} catch {
			// Ignore autoplay interruption if tab switches immediately
		}

		if (disposed || mySession !== sessionId || lockReason !== null) {
			stopWebcam()
			return
		}

		setHud('loading', 'loading squint detector...', { showRetry: false, showMeter: false })

		try {
			const landmarker = await loadLandmarker()
			if (disposed) {
				landmarker.close()
				return
			}
			faceLandmarker = landmarker
			if (mySession !== sessionId || lockReason !== null) {
				stopWebcam()
				return
			}
		} catch {
			if (disposed || mySession !== sessionId) return
			stopWebcam()
			setHud('off', 'detector offline — use glasses ↗', {
				showRetry: true,
				showMeter: false
			})
			return
		}

		webcamReady = true
		setHud(
			calibration ? 'tracking' : 'loading',
			calibration ? 'squint a little harder to focus' : 'learning your face…',
			{ showRetry: false, showMeter: true }
		)
		ensureAnimLoop()
	}

	const handleWearGlasses = () => {
		if (lockReason !== null || isAnimatingGlasses || disposed) return
		isAnimatingGlasses = true
		stopWebcam()

		if (povOverlay) {
			povOverlay.classList.remove('is-playing')
			void povOverlay.offsetWidth
			povOverlay.classList.add('is-playing')
		}

		ensureAnimLoop()

		// Ramp clarity to 1.0 right as the lenses line up with the viewer's eyes
		rampTimer = window.setTimeout(() => {
			if (disposed) return
			lockHiFi('glasses')
		}, POV_RAMP_START_MS)

		animEndTimer = window.setTimeout(() => {
			if (disposed) return
			povOverlay?.classList.remove('is-playing')
			isAnimatingGlasses = false
			displayClarity = 1
			targetClarity = 1
			applyVisualState(true)
		}, POV_ANIMATION_END_MS)
	}

	const handleReset = () => {
		if (lockReason === null || isAnimatingGlasses || disposed) return
		lockReason = null
		targetClarity = 0
		// Forget the saved baseline and learn the face in frame again.
		clearStoredCalibration()
		calibration = null
		calibrationSamples = []
		calibrationWarmup = CALIBRATION_WARMUP
		smoothFeatures = null
		updateLockUi()
		applyVisualState(true)
		ensureAnimLoop()
		if (wearBtn) wearBtn.dataset.ready = 'true'
		void startWebcamSquintDetection()
	}

	const handleRetryCamera = () => {
		if (lockReason !== null || disposed) return
		void startWebcamSquintDetection()
	}

	wearBtn?.addEventListener('click', handleWearGlasses)
	removeBtn?.addEventListener('click', handleReset)
	retryBtn?.addEventListener('click', handleRetryCamera)

	updateLockUi()
	applyVisualState(true)

	// Reveal the top-right "Wear glasses" button after 5 seconds
	revealTimer = window.setTimeout(() => {
		if (disposed || !wearBtn) return
		wearBtn.dataset.ready = 'true'
	}, GLASSES_REVEAL_DELAY_MS)

	// Immediately request webcam access on page load
	void startWebcamSquintDetection()

	return {
		teardown: () => {
			disposed = true
			stopWebcam()
			stopAnimLoop()
			if (revealTimer !== null) window.clearTimeout(revealTimer)
			if (rampTimer !== null) window.clearTimeout(rampTimer)
			if (animEndTimer !== null) window.clearTimeout(animEndTimer)
			wearBtn?.removeEventListener('click', handleWearGlasses)
			removeBtn?.removeEventListener('click', handleReset)
			retryBtn?.removeEventListener('click', handleRetryCamera)
			debugEl?.remove()
			if (faceLandmarker) {
				try {
					faceLandmarker.close()
				} catch {
					// Ignore close errors
				}
				faceLandmarker = null
			}
		}
	}
}

function initSquintPage() {
	cleanupSquintPage()
	const root = document.getElementById('squint-experiment-root')
	if (!root) return
	activeController = mountSquintExperiment(root)
}

function cleanupSquintPage() {
	if (activeController) {
		activeController.teardown()
		activeController = null
	}
}

export function setupSquintExperiment() {
	if (window.__squintExperimentSetup) {
		initSquintPage()
		return
	}
	window.__squintExperimentSetup = true

	initSquintPage()
	document.addEventListener('astro:after-swap', initSquintPage)
	document.addEventListener('astro:before-swap', cleanupSquintPage)
	window.addEventListener('pagehide', cleanupSquintPage)
}
