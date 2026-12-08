import type { FaceLandmarker, NormalizedLandmark } from '@mediapipe/tasks-vision'

declare global {
	interface Window {
		__squintExperimentSetup?: boolean
	}
}

const MEDIAPIPE_WASM_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.3.0/wasm'
const FACE_LANDMARKER_MODEL_URL =
	'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task'

/**
 * Central configuration for the /squint experience.
 * Append `?debug` to `/squint` to inspect live cue scores while tuning these values.
 */
export const SQUINT_CONFIG = {
	// --- Inference & Timing ---
	/** Ideal webcam capture resolution (640x480 feeds FaceMesh's 256x256 face crop cleanly). */
	cameraWidth: 640,
	cameraHeight: 480,
	/** Minimum interval between MediaPipe inference frames (ms). ~33ms ≈ 30fps. */
	minInferIntervalMs: 26,
	/** Delay before revealing the top-right "Wear glasses" fallback button (ms). */
	glassesRevealDelayMs: 5000,
	/** Delay into the POV glasses animation when clarity ramps to 1.0 (ms). */
	povRampStartMs: 360,
	/** Total duration of the POV glasses animation (ms). */
	povAnimationEndMs: 1180,

	// --- Calibration ---
	/** Initial settling frames skipped before sampling the neutral baseline. */
	calibrationWarmupFrames: 1,
	/** Clean (non-blink) frames sampled to build the personal baseline (~130ms at 30fps). */
	calibrationSampleFrames: 4,
	/**
	 * Gentle neutral-pose drift adaptation (0 = frozen baseline forever).
	 * Only adapts when score < baselineDriftMaxScore and not blinking, so reading
	 * gaze / posture shifts re-center without chasing an active squint.
	 */
	baselineDriftAlpha: 0.008,
	baselineDriftMaxScore: 0.28,

	// --- Slight-Squint Detection ---
	/** Score where the Lo-Fi -> Hi-Fi optical crossfade begins. */
	previewStartScore: 0.38,
	/** Score that reaches full 1.0 Hi-Fi clarity. */
	fullFocusScore: 0.88,
	/** Multiplier on baseline MAD spread when normalizing per-channel deltas. */
	cueSpreadMultiplier: 2.0,

	/** Eye aperture shrink fraction that counts as a squint (0.11 = 11% narrower). */
	eyeNarrowFraction: 0.11,
	/** Dampen raw eyelid aperture vs. MediaPipe eyeSquint so looking down doesn't fake a squint. */
	eyeLidOnlyScale: 0.65,
	/** MediaPipe eyeSquint blendshape rise that counts as a slight squint. */
	eyeSquintMinDelta: 0.09,
	/** Cheek-squint blendshape rise that counts as slight cheekbone engagement. */
	cheekMinDelta: 0.07,
	/** Geometric cheekbone lift (fraction of face width) for slight cheek engagement. */
	liftMinDelta: 0.006,
	/** Face-size growth fraction for leaning slightly closer (optional bonus cue). */
	headCloserFraction: 0.055,

	/**
	 * Channel weights.
	 * No single channel alone can reach `fullFocusScore`:
	 * - Eyes are primary (0.45 * 1.25 max = 0.56 < 0.88)
	 * - Cheeks corroborate (0.35) and leaning closer is a bonus (0.25)
	 * - Both cheek and head are gated by `eyeGate` so smiling or leaning with
	 *   wide-open eyes cannot trigger focus.
	 */
	eyeWeight: 0.45,
	cheekWeight: 0.35,
	headBonusWeight: 0.25,
	eyeGateStart: 0.2,
	eyeGateFull: 0.55,

	// --- Blink Rejection ---
	/** MediaPipe eyeBlink average above which a frame is treated as a blink. */
	blinkGate: 0.52,
	/** Eye aperture fraction below which a frame is treated as a blink. */
	blinkEarFraction: 0.5,

	// --- Live Transition & Lock Behavior ---
	/** Frame-rate-independent feature smoothing time constant (ms). Lower = snappier. */
	featureSmoothTauMs: 45,
	/** Optical clarity time constant when focusing IN (Lo-Fi -> Hi-Fi, ms). */
	focusInTauMs: 65,
	/** Optical clarity time constant when relaxing OUT (Hi-Fi -> Lo-Fi, ms). */
	relaxOutTauMs: 160,
	/** Brief hold before relaxing down from a peak squint (prevents micro-jitter, ms). */
	releaseGraceMs: 80,
	/**
	 * When false (default), squinting is live & continuous: Hi-Fi stays sharp while
	 * squinting and dissolves back to Lo-Fi when you relax. Set true to lock Hi-Fi
	 * after holding a squint for `squintLockHoldMs`.
	 */
	lockOnSquint: false,
	squintLockHoldMs: 280
} as const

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
	eyeGate: number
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

function adaptNeutralBaseline(cal: Calibration, f: Features, alpha: number) {
	if (alpha <= 0) return
	cal.cheek.mean += (f.cheek - cal.cheek.mean) * alpha
	cal.lift.mean += (f.lift - cal.lift.mean) * alpha
	cal.eyes.mean += (f.eyes - cal.eyes.mean) * alpha
	cal.eyeSquint.mean += (f.eyeSquint - cal.eyeSquint.mean) * alpha
	cal.near.mean += (f.near - cal.near.mean) * alpha
}

/** 1.0 means a clear slight movement. Extra effort saturates cleanly. */
function slight(delta: number, spread: number, minDelta: number, cap = 1.25): number {
	return clamp(delta / Math.max(SQUINT_CONFIG.cueSpreadMultiplier * spread, minDelta), 0, cap)
}

function scoreSquint(f: Features, cal: Calibration): SquintScore {
	const eyeFromLids = slight(
		cal.eyes.mean - f.eyes,
		cal.eyes.spread,
		Math.max(cal.eyes.mean * SQUINT_CONFIG.eyeNarrowFraction, 0.012)
	)
	const eyeFromModel = slight(
		f.eyeSquint - cal.eyeSquint.mean,
		cal.eyeSquint.spread,
		SQUINT_CONFIG.eyeSquintMinDelta
	)
	// Raw eyelid aperture drops when simply looking down at the page; MediaPipe's
	// eyeSquint blendshape specifically tracks lower-lid squint tension.
	const eyeCue = Math.max(eyeFromModel, eyeFromLids * SQUINT_CONFIG.eyeLidOnlyScale)

	const headCue = slight(
		f.near - cal.near.mean,
		cal.near.spread,
		Math.max(cal.near.mean * SQUINT_CONFIG.headCloserFraction, 0.0035),
		1.2
	)

	const cheekFromModel = slight(
		f.cheek - cal.cheek.mean,
		cal.cheek.spread,
		SQUINT_CONFIG.cheekMinDelta
	)
	const cheekFromBones = slight(
		f.lift - cal.lift.mean,
		cal.lift.spread,
		SQUINT_CONFIG.liftMinDelta
	)
	const cheekCue = Math.max(cheekFromModel, cheekFromBones)

	// Gate cheek & head cues on slight eye narrowing so smiling or leaning in
	// with wide-open eyes does not trigger false focus.
	const eyeGate = smoothstep(SQUINT_CONFIG.eyeGateStart, SQUINT_CONFIG.eyeGateFull, eyeCue)
	const score =
		SQUINT_CONFIG.eyeWeight * eyeCue +
		eyeGate * (SQUINT_CONFIG.cheekWeight * cheekCue + SQUINT_CONFIG.headBonusWeight * headCue)

	return { score, eyeCue, eyeGate, headCue, cheekCue }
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
	let landmarkerPromise: Promise<FaceLandmarker> | null = null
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

	let calibration: Calibration | null = null
	let calibrationSamples: Features[] = []
	let calibrationWarmup = SQUINT_CONFIG.calibrationWarmupFrames
	let holdStart = 0
	let peakClarity = 0
	let lastPeakTime = 0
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
			cal
				? `baseline ready (drift=${SQUINT_CONFIG.baselineDriftAlpha})`
				: `calibrating ${calibrationSamples.length}/${SQUINT_CONFIG.calibrationSampleFrames}`,
			`eyes   ${(eyeDelta * 100).toFixed(1)}% smaller${cal ? `  squint ${f.eyeSquint.toFixed(3)}` : ''}`,
			`head   ${(nearDelta * 100).toFixed(1)}% closer`,
			`cheeks ${f.cheek.toFixed(3)}${cal ? `  Δ${(f.cheek - cal.cheek.mean).toFixed(3)}` : ''}  bones Δ${cal ? (f.lift - cal.lift.mean).toFixed(4) : '—'}`,
			s
				? `cues   eye ${s.eyeCue.toFixed(2)} (gate ${s.eyeGate.toFixed(2)})  cheek ${s.cheekCue.toFixed(2)}  head ${s.headCue.toFixed(2)}`
				: '',
			s
				? `score  ${s.score.toFixed(2)}  target ${targetClarity.toFixed(2)}  clarity ${displayClarity.toFixed(2)}`
				: '',
			note
		]
			.filter(Boolean)
			.join('\n')
	}

	const resetTransientTracking = () => {
		holdStart = 0
		peakClarity = 0
		lastPeakTime = 0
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

	const loadLandmarker = (): Promise<FaceLandmarker> => {
		if (faceLandmarker) return Promise.resolve(faceLandmarker)
		if (landmarkerPromise) return landmarkerPromise

		landmarkerPromise = (async () => {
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
		})().catch((err) => {
			landmarkerPromise = null
			throw err
		})

		return landmarkerPromise
	}

	let ensureAnimLoop: () => void = () => {}

	const lockHiFi = (reason: LockReason) => {
		lockReason = reason
		holdStart = 0
		peakClarity = 1
		targetClarity = 1
		stopWebcam()
		updateLockUi()
		applyVisualState(true)
		ensureAnimLoop()
	}

	const runInference = (now: number) => {
		if (!webcamReady || lockReason !== null || isAnimatingGlasses || document.hidden) return
		if (!video || !faceLandmarker || video.readyState < 2) return
		if (video.currentTime === lastVideoTime || now - lastInferTime < SQUINT_CONFIG.minInferIntervalMs)
			return

		const inferDt = lastInferTime > 0 ? clamp(now - lastInferTime, 10, 120) : 33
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
			peakClarity = 0
			targetClarity = 0
			setHud('no-face', 'move face into view', { showRetry: false, showMeter: true })
			renderDebug(null, null)
			return
		}

		// 1. Fast, blink-filtered personal baseline (~4 clean frames ≈ 130ms).
		if (!calibration) {
			targetClarity = 0
			if (calibrationWarmup > 0) {
				calibrationWarmup -= 1
			} else if (features.blink < SQUINT_CONFIG.blinkGate) {
				calibrationSamples.push(features)
			}
			if (meterEl) {
				const progress = calibrationSamples.length / SQUINT_CONFIG.calibrationSampleFrames
				meterEl.style.width = `${Math.round(progress * 100)}%`
			}
			setHud('loading', 'calibrating…', {
				showRetry: false,
				showMeter: true
			})
			if (calibrationSamples.length >= SQUINT_CONFIG.calibrationSampleFrames) {
				calibration = buildCalibration(calibrationSamples)
				smoothFeatures = { ...features }
				calibrationSamples = []
				if (meterEl) meterEl.style.width = '0%'
				setHud('tracking', 'squint slightly to focus', {
					showRetry: false,
					showMeter: true
				})
			}
			renderDebug(features, null)
			return
		}

		// A full blink is not a squint. Hold current clarity steady across the blink.
		if (
			features.blink >= SQUINT_CONFIG.blinkGate ||
			features.eyes < calibration.eyes.mean * SQUINT_CONFIG.blinkEarFraction
		) {
			renderDebug(features, scoreSquint(smoothFeatures ?? features, calibration), 'blink')
			return
		}

		// Frame-rate-independent exponential smoothing of raw facial features.
		const prev = smoothFeatures ?? features
		const alpha = 1 - Math.exp(-inferDt / SQUINT_CONFIG.featureSmoothTauMs)
		const blend = (current: number, next: number) => current + (next - current) * alpha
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

		// Gently re-center baseline during neutral posture so shifting in a chair
		// doesn't permanently skew detection, without ever chasing an active squint.
		if (s.score < SQUINT_CONFIG.baselineDriftMaxScore && features.blink < 0.25) {
			adaptNeutralBaseline(calibration, smoothed, SQUINT_CONFIG.baselineDriftAlpha)
		}

		// Optional legacy lock mode (disabled by default for continuous live squinting).
		if (SQUINT_CONFIG.lockOnSquint) {
			if (s.score >= SQUINT_CONFIG.fullFocusScore) {
				if (!holdStart) holdStart = now
				if (now - holdStart >= SQUINT_CONFIG.squintLockHoldMs) {
					renderDebug(smoothed, s, 'LOCKED')
					lockHiFi('squint')
					return
				}
			} else {
				holdStart = 0
			}
		}

		// 2. Continuous live clarity mapping with brief peak-release grace to avoid micro-jitter.
		const rawClarity = smoothstep(
			SQUINT_CONFIG.previewStartScore,
			SQUINT_CONFIG.fullFocusScore,
			s.score
		)

		if (rawClarity >= peakClarity - 0.04) {
			peakClarity = Math.max(peakClarity, rawClarity)
			lastPeakTime = now
			targetClarity = rawClarity
		} else if (now - lastPeakTime < SQUINT_CONFIG.releaseGraceMs) {
			// Hold briefly so tiny facial twitches while reading don't flicker clarity.
			targetClarity = Math.max(rawClarity, peakClarity)
		} else {
			peakClarity = rawClarity
			targetClarity = rawClarity
		}

		if (targetClarity >= 0.92) {
			setHud('squinting', 'in focus', { showRetry: false, showMeter: true })
		} else if (targetClarity > 0.08) {
			setHud('squinting', 'focusing…', { showRetry: false, showMeter: true })
		} else {
			setHud('tracking', 'squint slightly to focus', { showRetry: false, showMeter: true })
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

		// Frame-rate-independent asymmetric clarity interpolation (snappy focus in, gentle relax out)
		const diff = targetClarity - displayClarity
		if (Math.abs(diff) > 0.001) {
			const tau = diff > 0 ? SQUINT_CONFIG.focusInTauMs : SQUINT_CONFIG.relaxOutTauMs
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

		// Kick off MediaPipe WASM + model download in parallel with the webcam prompt.
		const pendingLandmarker = loadLandmarker()
		void pendingLandmarker.catch(() => {})
		setHud('loading', 'starting camera…', { showRetry: false, showMeter: false })

		let stream: MediaStream
		try {
			stream = await navigator.mediaDevices.getUserMedia({
				video: {
					facingMode: 'user',
					width: { ideal: SQUINT_CONFIG.cameraWidth },
					height: { ideal: SQUINT_CONFIG.cameraHeight },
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

		if (!faceLandmarker) {
			setHud('loading', 'loading detector…', { showRetry: false, showMeter: false })
		}

		try {
			const landmarker = await pendingLandmarker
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
			calibration ? 'squint slightly to focus' : 'calibrating…',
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
		}, SQUINT_CONFIG.povRampStartMs)

		animEndTimer = window.setTimeout(() => {
			if (disposed) return
			povOverlay?.classList.remove('is-playing')
			isAnimatingGlasses = false
			displayClarity = 1
			targetClarity = 1
			applyVisualState(true)
		}, SQUINT_CONFIG.povAnimationEndMs)
	}

	const handleReset = () => {
		if (lockReason === null || isAnimatingGlasses || disposed) return
		lockReason = null
		targetClarity = 0
		calibration = null
		calibrationSamples = []
		calibrationWarmup = SQUINT_CONFIG.calibrationWarmupFrames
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
	}, SQUINT_CONFIG.glassesRevealDelayMs)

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
			landmarkerPromise = null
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
