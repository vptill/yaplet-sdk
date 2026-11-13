import ConsoleLogManager from "./ConsoleLogManager";
import FrameManager from "./FrameManager";
import Session from "./Session";
import StreamedEvent from "./StreamedEvent";
import ModuleRegistry from "./ModuleRegistry";
import ReplaySignals from "./ReplaySignals";
import { evaluatePageRules } from "./RuleEvaluator";

const FLUSH_INTERVAL_MS = 60000;
const UPLOAD_RETRY_DELAY_MS = 5000;
const JSON_CONTENT_TYPE = "application/json;charset=UTF-8";
const GZIP_CONTENT_TYPE = "application/gzip";
// Real actions only. No "scroll": a page scrolls itself (a chat list jumping to a new
// message), which kept untouched tabs "busy". A mousemove counts only when the pointer moved.
const ACTIVITY_EVENTS = ["mousemove", "mousedown", "click", "keydown", "wheel", "touchstart"];
const ACTIVITY_LISTENER_OPTIONS = { capture: true, passive: true };
const RAGE_CLICK_WINDOW_MS = 1200;
const RAGE_CLICK_THRESHOLD = 3;
const RAGE_CLICK_GRID_SIZE = 40;
const MAX_URL_HISTORY = 20;
const JOURNEY_STATE_KEY = "yaplet-replay-journey";
// Parts this tab sent and has not heard back about yet, so the next page load in the tab can count the ones whose page
// closed or reloaded before the answer came.
const PENDING_PARTS_KEY = "yaplet-replay-pending";
const MAX_PENDING_PARTS = 50;
const JOURNEY_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const IDLE_THRESHOLD_MS = 30000;
// Stand-in for requestAnimationFrame when the page is not being painted (it never fires then).
const WAKE_FALLBACK_MS = 100;

function generateId() {
	if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
		return crypto.randomUUID();
	}
	return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
		const r = (Math.random() * 16) | 0;
		const v = c === "x" ? r : (r & 0x3) | 0x8;
		return v.toString(16);
	});
}

export default class ReplayManager {
	enabled = false;
	running = false;
	paused = false;
	flushInterval = null;
	urlInterval = null;
	urlHistory = [];
	lastTrackedUrl = null;
	rageClickBuckets = new Map();
	rageClicks = 0;
	journeyId = null;
	journeyStartedAt = null;
	journeySegmentIndex = 0;
	previousReplayId = null;
	navigationType = "navigate";
	boundVisibilityHandler = null;
	boundPageHideHandler = null;
	boundBeforeUnloadHandler = null;
	boundClickHandler = null;
	boundUserActivityHandler = null;
	replayRules = null;
	idleMs = 0;
	lastIdleCheck = 0;
	lastUserActivity = 0;
	// Recorder sleep: while asleep nothing is recorded or uploaded. It sleeps when the tab is
	// hidden, when the page is left, and at a minute mark after 30 s without any action (unless
	// the widget is open); the next action, or the tab being shown, wakes it with a fresh page copy.
	sleeping = false;
	// A wake asked for by an action runs after the next paint (see scheduleWake); the token
	// lets stop / pause / sleep cancel one that is still waiting.
	wakeScheduled = false;
	wakeToken = 0;
	partHadAction = false;
	firstPartSent = false; // per page load: the page's first part is always sent
	failedUploads = 0; // parts finally lost since the last report, sent with the next part
	// Sent with the next part like failedUploads, to tell apart the losses it does not see: parts the server answered
	// without storing them (a "skipped" answer other than the deliberate stops), and parts whose upload never got an
	// answer (cut off, or left unanswered by an earlier page load of this tab that closed or reloaded first).
	refusedUploads = 0;
	unfinishedUploads = 0;
	// Part number → the counts it carried, for parts sent from this page load and not answered yet (not the parts sent
	// when leaving the page: those rarely get their answer, so they would always look unfinished).
	pendingParts = new Map();
	pendingChecked = false; // the earlier page load's unanswered parts are counted once per page load
	consoleErrorBase = 0;
	customEventBase = 0;
	lastPointerX = null;
	lastPointerY = null;

	static instance;
	static getInstance() {
		if (!this.instance) {
			this.instance = new ReplayManager();
		}
		return this.instance;
	}

	constructor() {
		this.boundVisibilityHandler = this.handleVisibilityChange.bind(this);
		this.boundPageHideHandler = this.handlePageHide.bind(this);
		this.boundBeforeUnloadHandler = this.handleBeforeUnload.bind(this);
		this.boundClickHandler = this.handleClick.bind(this);
		this.boundUserActivityHandler = this.handleUserActivity.bind(this);
	}

	updateFromConfig(flowConfig) {
		const shouldEnable = !!flowConfig?.enableWebReplays;
		this.enabled = shouldEnable;
		this.replayRules = flowConfig?.replayRules || null;

		if (shouldEnable) {
			this.start();
		} else {
			this.stop();
		}
	}

	start() {
		if (!this.enabled || this.running) {
			return;
		}

		// Check page rules before starting
		if (this.replayRules?.pageQuery?.children?.length > 0) {
			const matches = evaluatePageRules(this.replayRules.pageQuery, window.location.href);
			if (!matches) {
				// Page doesn't match — don't start, but stay enabled for future URL changes
				this.startUrlMonitoring();
				return;
			}
		}

		this.running = true;
		this.paused = false;
		this.sleeping = false;
		this.lastIdleCheck = Date.now();
		this.lastUserActivity = Date.now();
		this.idleMs = 0;
		this.ensureJourneyState();
		this.trackCurrentUrl();

		ReplaySignals.getInstance().install();
		if (document.visibilityState === "hidden") {
			// Opened in a background tab: start asleep, wake when the tab is first shown.
			this.sleeping = true;
		} else {
			this.startRecording();
		}

		this.flushInterval = setInterval(() => {
			this.onTick();
		}, FLUSH_INTERVAL_MS);

		this.startUrlMonitoring();
		this.addListeners();
	}

	addListeners() {
		document.addEventListener("visibilitychange", this.boundVisibilityHandler);
		window.addEventListener("pagehide", this.boundPageHideHandler);
		window.addEventListener("beforeunload", this.boundBeforeUnloadHandler);
		document.addEventListener("click", this.boundClickHandler, true);

		for (let i = 0; i < ACTIVITY_EVENTS.length; i++) {
			document.addEventListener(ACTIVITY_EVENTS[i], this.boundUserActivityHandler, ACTIVITY_LISTENER_OPTIONS);
		}
	}

	removeListeners() {
		document.removeEventListener("visibilitychange", this.boundVisibilityHandler);
		window.removeEventListener("pagehide", this.boundPageHideHandler);
		window.removeEventListener("beforeunload", this.boundBeforeUnloadHandler);
		document.removeEventListener("click", this.boundClickHandler, true);

		for (let i = 0; i < ACTIVITY_EVENTS.length; i++) {
			document.removeEventListener(ACTIVITY_EVENTS[i], this.boundUserActivityHandler, ACTIVITY_LISTENER_OPTIONS);
		}
	}

	/**
	 * Starts the recorder (a fresh full page copy) and a new part.
	 */
	startRecording() {
		const ReplayRecorder = ModuleRegistry.get("ReplayRecorder");
		if (ReplayRecorder) {
			ReplayRecorder.getInstance().start();
		}
		this.beginPart();
		ReplaySignals.getInstance().setCounting(true);
	}

	/**
	 * Resets everything counted per part. The part's counts are differences against the
	 * page-wide totals read here.
	 */
	beginPart() {
		this.partHadAction = false;
		this.rageClickBuckets = new Map();
		this.rageClicks = 0;
		ReplaySignals.getInstance().take();
		this.consoleErrorBase = ConsoleLogManager.getInstance().errorCount;
		this.customEventBase = StreamedEvent.getInstance().customEventTotal;
	}

	/**
	 * Stops recording until the next action or until the tab is shown. Callers send (or
	 * drop) the current part first with flushReplay().
	 */
	sleep() {
		this.cancelScheduledWake();
		if (!this.running || this.sleeping) {
			return;
		}
		this.sleeping = true;

		const ReplayRecorder = ModuleRegistry.get("ReplayRecorder");
		if (ReplayRecorder) {
			ReplayRecorder.getInstance().stop();
		}
		ReplaySignals.getInstance().setCounting(false);
	}

	/**
	 * Starts recording again after sleep, with a fresh page copy. lastUserActivity is left
	 * alone: a tab shown again with nobody touching it goes back to sleep at the next minute
	 * mark, and that part is dropped.
	 */
	wake() {
		this.sleeping = false;
		this.lastIdleCheck = Date.now();
		this.urlHistory = this.lastTrackedUrl ? [this.lastTrackedUrl] : [];
		this.startRecording();
	}

	/**
	 * Wakes the recorder after the next paint instead of inside the visitor's action: the fresh
	 * page copy is built synchronously (tens to hundreds of ms on heavy pages), and the tap or
	 * key that woke it would otherwise wait for it before the page could answer. Several actions
	 * schedule one wake. requestAnimationFrame does not run while a page is not being painted
	 * (a background tab), so a short timer stands in for it there; whichever comes first wins.
	 */
	scheduleWake() {
		if (this.wakeScheduled) {
			return;
		}
		this.wakeScheduled = true;
		const token = ++this.wakeToken;

		const run = () => {
			if (token !== this.wakeToken) {
				return; // cancelled, or already run
			}
			this.wakeToken++;
			this.wakeScheduled = false;
			try {
				if (!this.sleeping || !this.running || this.paused || document.visibilityState === "hidden") {
					return;
				}
				this.wake();
				// The waking action belongs to the new part.
				this.partHadAction = true;
			} catch (error) {}
		};

		let afterPaint = false;
		const onPaint = () => {
			if (afterPaint) {
				return;
			}
			afterPaint = true;
			setTimeout(run, 0);
		};
		try {
			if (typeof requestAnimationFrame === "function") {
				requestAnimationFrame(onPaint);
			}
		} catch (error) {}
		setTimeout(onPaint, WAKE_FALLBACK_MS);
	}

	cancelScheduledWake() {
		this.wakeScheduled = false;
		this.wakeToken++;
	}

	/**
	 * Minute mark: after 30 s without any action (and the widget closed — typing inside the
	 * widget's frame never reaches the page) send what is there and sleep; otherwise the
	 * usual minute upload.
	 */
	onTick() {
		if (this.sleeping) {
			return;
		}

		let widgetOpen = false;
		try {
			widgetOpen = FrameManager.getInstance().isOpened();
		} catch (error) {}

		if (Date.now() - this.lastUserActivity >= IDLE_THRESHOLD_MS && !widgetOpen) {
			this.flushReplay("idle");
			this.sleep();
		} else {
			this.flushReplay("interval");
		}
	}

	startUrlMonitoring() {
		if (this.urlInterval) return;
		this.urlInterval = setInterval(() => {
			this.trackCurrentUrl();
			this.trackIdle();
		}, 1000);
	}

	stopUrlMonitoring() {
		if (this.urlInterval) {
			clearInterval(this.urlInterval);
			this.urlInterval = null;
		}
	}

	stop() {
		this.cancelScheduledWake();
		this.running = false;
		this.paused = false;
		this.sleeping = false;
		this.partHadAction = false;
		ReplaySignals.getInstance().setCounting(false);

		const ReplayRecorder = ModuleRegistry.get("ReplayRecorder");
		if (ReplayRecorder) {
			ReplayRecorder.getInstance().stop();
		}

		if (this.flushInterval) {
			clearInterval(this.flushInterval);
			this.flushInterval = null;
		}

		this.stopUrlMonitoring();
		this.removeListeners();

		this.rageClickBuckets = new Map();
		this.rageClicks = 0;
		this.urlHistory = [];
		this.lastTrackedUrl = null;
		this.journeyId = null;
		this.journeyStartedAt = null;
		this.journeySegmentIndex = 0;
		this.previousReplayId = null;
		this.idleMs = 0;
		this.lastIdleCheck = 0;
		this.lastUserActivity = 0;
	}

	/**
	 * Pause recording — stops rrweb but preserves journey state for resume.
	 * Called when URL no longer matches page rules.
	 */
	pause() {
		if (!this.running || this.paused) return;

		this.cancelScheduledWake();
		this.flushReplay("pause");

		const ReplayRecorder = ModuleRegistry.get("ReplayRecorder");
		if (ReplayRecorder) {
			ReplayRecorder.getInstance().stop();
		}

		this.paused = true;
		this.running = false;
		this.sleeping = false;
		ReplaySignals.getInstance().setCounting(false);

		if (this.flushInterval) {
			clearInterval(this.flushInterval);
			this.flushInterval = null;
		}

		this.removeListeners();

		// Persist journey state with paused flag so we can resume
		this.persistJourneyState(true);
	}

	/**
	 * Resume recording within the same journey after pause.
	 * Called when URL matches page rules again (within idle timeout).
	 */
	resume() {
		if (this.running || !this.paused || !this.enabled) return;

		// Check idle timeout — if too long since last activity, start fresh
		const state = this.loadJourneyState();
		const lastActivityAt = Number(state?.lastActivityAt || 0);
		if (!lastActivityAt || Date.now() - lastActivityAt > JOURNEY_IDLE_TIMEOUT_MS) {
			// Journey expired — start a fresh one
			this.paused = false;
			this.journeyId = null;
			this.start();
			return;
		}

		this.paused = false;
		this.running = true;
		this.sleeping = false;
		this.lastIdleCheck = Date.now();
		this.lastUserActivity = Date.now();
		this.idleMs = 0;

		ReplaySignals.getInstance().install();
		if (document.visibilityState === "hidden") {
			this.sleeping = true;
		} else {
			this.startRecording();
		}

		this.flushInterval = setInterval(() => {
			this.onTick();
		}, FLUSH_INTERVAL_MS);

		this.addListeners();

		this.persistJourneyState(false);
	}

	loadJourneyState() {
		try {
			const raw = sessionStorage.getItem(JOURNEY_STATE_KEY);
			if (!raw) return null;
			const parsed = JSON.parse(raw);
			if (!parsed || typeof parsed !== "object") return null;
			return parsed;
		} catch (error) {
			return null;
		}
	}

	persistJourneyState(paused = false) {
		try {
			sessionStorage.setItem(
				JOURNEY_STATE_KEY,
				JSON.stringify({
					journeyId: this.journeyId,
					journeyStartedAt: this.journeyStartedAt,
					journeySegmentIndex: this.journeySegmentIndex,
					previousReplayId: this.previousReplayId,
					lastActivityAt: Date.now(),
					paused,
				}),
			);
		} catch (error) {}
	}

	getNavigationType() {
		try {
			if (typeof performance === "undefined" || typeof performance.getEntriesByType !== "function") {
				return "navigate";
			}

			const entries = performance.getEntriesByType("navigation");
			const entry = entries && entries.length > 0 ? entries[0] : null;
			if (entry && entry.type) {
				return entry.type;
			}
		} catch (error) {}
		return "navigate";
	}

	ensureJourneyState() {
		const now = Date.now();
		const current = this.loadJourneyState();
		const lastActivityAt = Number(current?.lastActivityAt || 0);
		const shouldRenew = !current?.journeyId || !lastActivityAt || now - lastActivityAt > JOURNEY_IDLE_TIMEOUT_MS;

		if (shouldRenew) {
			this.journeyId = generateId();
			this.journeyStartedAt = new Date(now).toISOString();
			this.journeySegmentIndex = 0;
			this.previousReplayId = null;
		} else {
			this.journeyId = current.journeyId;
			this.journeyStartedAt = current.journeyStartedAt || new Date(now).toISOString();
			this.journeySegmentIndex = Number(current.journeySegmentIndex || 0);
			this.previousReplayId = current.previousReplayId || null;
		}

		this.navigationType = this.getNavigationType();
		this.persistJourneyState(false);
		this.takeUnansweredParts();
	}

	/**
	 * Once per page load: the parts an earlier page load of this tab sent in this visit and never heard back about (the
	 * page closed or reloaded first) are counted as unfinished, with the counts they carried.
	 */
	takeUnansweredParts() {
		if (this.pendingChecked) {
			return;
		}
		this.pendingChecked = true;
		try {
			const raw = sessionStorage.getItem(PENDING_PARTS_KEY);
			sessionStorage.removeItem(PENDING_PARTS_KEY);
			if (!raw) {
				return;
			}
			const left = JSON.parse(raw);
			if (!left || left.journeyId !== this.journeyId || !Array.isArray(left.parts)) {
				return;
			}
			const parts = left.parts.slice(0, MAX_PENDING_PARTS);
			for (let i = 0; i < parts.length; i++) {
				const carried = parts[i] && parts[i][1];
				this.unfinishedUploads += 1;
				this.addCarried(carried);
			}
		} catch (error) {}
	}

	/** Keeps this page load's unanswered parts in the tab (see takeUnansweredParts). */
	persistPendingParts() {
		try {
			if (this.pendingParts.size === 0) {
				sessionStorage.removeItem(PENDING_PARTS_KEY);
				return;
			}
			const parts = Array.from(this.pendingParts.entries()).slice(-MAX_PENDING_PARTS);
			sessionStorage.setItem(PENDING_PARTS_KEY, JSON.stringify({ journeyId: this.journeyId, parts }));
		} catch (error) {}
	}

	/** The loss counts a lost part was carrying go back, to be sent with the next part. */
	addCarried(carried) {
		if (!carried || typeof carried !== "object") {
			return;
		}
		this.failedUploads += Math.max(0, Math.min(1000, Number(carried.failed) || 0));
		this.refusedUploads += Math.max(0, Math.min(1000, Number(carried.refused) || 0));
		this.unfinishedUploads += Math.max(0, Math.min(1000, Number(carried.unfinished) || 0));
	}

	handleVisibilityChange() {
		if (document.visibilityState === "hidden") {
			this.flushReplay("visibility_hidden");
			this.sleep();
		} else if (this.running && !this.paused && this.sleeping) {
			this.wake();
		}
	}

	handlePageHide() {
		this.flushReplay("page_hide");
		this.sleep();
	}

	handleBeforeUnload() {
		this.flushReplay("before_unload");
		this.sleep();
	}

	handleClick(event) {
		try {
			if (!event || typeof event.clientX !== "number" || typeof event.clientY !== "number") {
				return;
			}

			const gridX = Math.floor(event.clientX / RAGE_CLICK_GRID_SIZE);
			const gridY = Math.floor(event.clientY / RAGE_CLICK_GRID_SIZE);
			const key = `${gridX}:${gridY}`;
			const now = Date.now();

			const existing = this.rageClickBuckets.get(key) || [];
			const fresh = existing.filter((t) => now - t <= RAGE_CLICK_WINDOW_MS);
			fresh.push(now);
			this.rageClickBuckets.set(key, fresh);

			if (fresh.length === RAGE_CLICK_THRESHOLD) {
				this.rageClicks += 1;
				StreamedEvent.getInstance().logEvent("rageClick", {
					x: event.clientX,
					y: event.clientY,
					url: window.location.href,
				});
			}
		} catch (error) {}
	}

	handleUserActivity(event) {
		try {
			// A person's actions only: events fired by page code (element.click(), a dispatched
			// key) neither keep the recorder awake nor mark a part as acted in.
			if (event && event.isTrusted === false) {
				return;
			}
			if (event && event.type === "mousemove") {
				// Browsers fire mousemove without movement (content scrolling under a still
				// pointer); only a real change of position counts.
				if (event.clientX === this.lastPointerX && event.clientY === this.lastPointerY) {
					return;
				}
				this.lastPointerX = event.clientX;
				this.lastPointerY = event.clientY;
			}

			this.lastUserActivity = Date.now();
			this.partHadAction = true;

			if (this.sleeping && this.running && !this.paused && document.visibilityState !== "hidden") {
				this.scheduleWake();
			}
		} catch (error) {}
	}

	trackCurrentUrl() {
		try {
			const currentUrl = window.location.href;
			if (!currentUrl || currentUrl === this.lastTrackedUrl) {
				return;
			}

			this.lastTrackedUrl = currentUrl;

			// Evaluate page rules on URL change
			if (this.replayRules?.pageQuery?.children?.length > 0) {
				const matches = evaluatePageRules(this.replayRules.pageQuery, currentUrl);

				if (!matches && this.running && !this.paused) {
					this.pause();
					return;
				}

				if (matches && !this.running) {
					if (this.paused) {
						this.resume();
					} else {
						// First time URL matches — start recording
						this.start();
					}
				}
			}

			if (this.running) {
				this.urlHistory.push(currentUrl);
				if (this.urlHistory.length > MAX_URL_HISTORY) {
					this.urlHistory = this.urlHistory.slice(-MAX_URL_HISTORY);
				}
			}
		} catch (error) {}
	}

	/**
	 * Track idle time — called every 1s from urlInterval.
	 * Increments idleMs when no user interaction for > IDLE_THRESHOLD_MS.
	 */
	trackIdle() {
		// No idle time is added for stretches no part covers.
		if (!this.running || this.paused || this.sleeping) return;

		try {
			const now = Date.now();

			if (this.lastUserActivity && now - this.lastUserActivity > IDLE_THRESHOLD_MS) {
				const elapsed = now - this.lastIdleCheck;
				this.idleMs += elapsed;
			}

			this.lastIdleCheck = now;
		} catch (error) {}
	}

	/**
	 * Sends the current part.
	 * - "interval" (minute mark): sent once it has 20+ events, then recording goes on with a
	 *   new part.
	 * - every other reason (idle, visibility_hidden, page_hide, before_unload, pause): the
	 *   caller sleeps or pauses right after, so nothing restarts here. The part is sent if
	 *   someone did something in it or it is the page's first part (so every page load keeps
	 *   at least one copy); otherwise it is dropped.
	 */
	flushReplay(reason = "manual") {
		if (!this.running || !this.enabled || this.sleeping) {
			return;
		}

		const ReplayRecorder = ModuleRegistry.get("ReplayRecorder");
		if (!ReplayRecorder) {
			return;
		}

		const recorder = ReplayRecorder.getInstance();
		const replayData = recorder.getReplayData();
		const events = replayData?.events || [];

		if (reason === "interval") {
			if (!events || events.length < 20) {
				return;
			}

			this.sendReplay(replayData, reason);
			recorder.start();
			this.beginPart();
			this.urlHistory = this.lastTrackedUrl ? [this.lastTrackedUrl] : [];
			return;
		}

		if (events && events.length > 0 && (this.partHadAction || !this.firstPartSent)) {
			this.sendReplay(replayData, reason);
			this.urlHistory = this.lastTrackedUrl ? [this.lastTrackedUrl] : [];
		} else {
			// Dropped: its idle time must not be added to the next part.
			this.idleMs = 0;
		}
	}

	buildSignalSummary(replayData) {
		const events = replayData?.events || [];
		let replayClickCount = 0;
		let inputCount = 0;
		let scrollCount = 0;

		for (let i = 0; i < events.length; i++) {
			const ev = events[i];
			if (!ev || ev.type !== 3 || !ev.data) continue;
			if (ev.data.source === 2) replayClickCount++;
			if (ev.data.source === 5) inputCount++;
			if (ev.data.source === 3) scrollCount++;
		}

		// Per part: the page-wide running totals minus their reading at the part's start,
		// plus what ReplaySignals counted during the part.
		const signals = ReplaySignals.getInstance().take();
		const consoleErrorTotal = ConsoleLogManager.getInstance().errorCount;
		const customEventTotal = StreamedEvent.getInstance().customEventTotal;
		const consoleErrors = signals.scriptErrors + Math.max(0, consoleErrorTotal - this.consoleErrorBase);
		const customEventCount = Math.max(0, customEventTotal - this.customEventBase);
		this.consoleErrorBase = consoleErrorTotal;
		this.customEventBase = customEventTotal;

		return {
			rageClicks: this.rageClicks,
			replayClickCount,
			inputCount,
			scrollCount,
			consoleErrors,
			networkErrors: signals.failedRequests,
			customEventCount,
		};
	}

	sendReplay(replayData, reason) {
		try {
			if (!Session.getInstance().ready) {
				return;
			}

			this.ensureJourneyState();
			const clientReplayId = generateId();
			const nextSegmentIndex = this.journeySegmentIndex + 1;

			// Lost parts are reported once, with the next part that is sent.
			const reported = { failed: this.failedUploads, refused: this.refusedUploads, unfinished: this.unfinishedUploads };
			const signalSummary = this.buildSignalSummary(replayData);
			signalSummary.failedUploads = reported.failed;
			signalSummary.refusedUploads = reported.refused;
			signalSummary.unfinishedUploads = reported.unfinished;

			const text = JSON.stringify({
				clientReplayId,
				webReplay: replayData,
				reason,
				urlHistory: this.urlHistory,
				sessionJourneyId: this.journeyId,
				segmentIndex: nextSegmentIndex,
				previousReplayId: this.previousReplayId,
				navigationType: this.navigationType,
				journeyStartedAt: this.journeyStartedAt,
				signalSummary,
				idleMs: this.idleMs,
			});

			// The part number advances whatever happens to the upload: a lost part shows as a
			// missing number in the visit.
			this.failedUploads = 0;
			this.refusedUploads = 0;
			this.unfinishedUploads = 0;
			this.firstPartSent = true;
			this.journeySegmentIndex = nextSegmentIndex;
			this.previousReplayId = clientReplayId;
			this.idleMs = 0;
			this.persistJourneyState(false);

			// Leaving the page: plain and at once — a closing page does not wait for packing.
			const leaving = reason === "page_hide" || reason === "before_unload";
			if (!leaving) {
				this.pendingParts.set(nextSegmentIndex, reported);
				this.persistPendingParts();
			}
			if (leaving || typeof CompressionStream !== "function") {
				this.postPart(text, JSON_CONTENT_TYPE, reported, 0, leaving, nextSegmentIndex);
				return;
			}

			this.packAndPost(text, reported, nextSegmentIndex);
		} catch (error) {}
	}

	/**
	 * Sends the part gzipped (the same JSON text, packed in the browser). If packing fails,
	 * the plain text goes instead.
	 */
	packAndPost(text, reported, partNumber) {
		let packing;
		try {
			packing = new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).blob();
		} catch (error) {
			this.postPart(text, JSON_CONTENT_TYPE, reported, 0, false, partNumber);
			return;
		}

		packing.then(
			(blob) => {
				this.postPart(blob, GZIP_CONTENT_TYPE, reported, 0, false, partNumber);
			},
			() => {
				this.postPart(text, JSON_CONTENT_TYPE, reported, 0, false, partNumber);
			},
		);
	}

	/**
	 * Uploads one part and checks the answer. Stored ("ok") is success; so are the deliberate
	 * stops ("skipped" with rules_not_matched or ceiling_reached), after which recording stops.
	 * Any other "skipped" answer stored nothing: counted in refusedUploads. No answer, a server
	 * error or "busy" (503) is retried once, 5 s later, with the same body (same clientReplayId
	 * and segmentIndex — the server's upsert makes a duplicate harmless); never when leaving the
	 * page, and never for 429, 413, 400, 401 or 404. A part finally lost is added to
	 * failedUploads; an upload cut off without an answer to unfinishedUploads. Either way the
	 * earlier losses the part was carrying (`reported`) go back to be sent again.
	 */
	postPart(payload, contentType, reported, attempt, leaving, partNumber) {
		let finished = false;
		// The part has its answer (or is given up on): it is no longer waiting.
		const settle = () => {
			if (!leaving && this.pendingParts.delete(partNumber)) {
				this.persistPendingParts();
			}
		};
		const lost = (kind) => {
			this.addCarried(reported);
			this[kind] += 1;
			settle();
		};
		const fail = (retryable) => {
			if (finished) {
				return;
			}
			finished = true;

			if (retryable && attempt === 0 && !leaving) {
				setTimeout(() => {
					this.postPart(payload, contentType, reported, 1, leaving, partNumber);
				}, UPLOAD_RETRY_DELAY_MS);
				return;
			}

			lost("failedUploads");
		};

		try {
			const http = new XMLHttpRequest();
			http.open("POST", Session.getInstance().apiUrl + "/sdk/replays");
			http.setRequestHeader("Content-Type", contentType);
			Session.getInstance().injectSession(http);

			http.onload = () => {
				if (finished) {
					return;
				}

				const status = http.status;
				let response = null;
				try {
					response = JSON.parse(http.responseText);
				} catch (e) {}

				if (status >= 200 && status < 300 && response && (response.recording_status === "ok" || response.skipped)) {
					finished = true;
					if (response.skipped && (response.reason === "rules_not_matched" || response.reason === "ceiling_reached")) {
						settle();
						this.stop();
					} else if (response.skipped) {
						lost("refusedUploads");
					} else {
						settle();
					}
					return;
				}

				fail(status === 0 || status >= 500);
			};
			http.onerror = () => fail(true);
			http.ontimeout = () => fail(true);
			http.onabort = () => {
				if (finished) {
					return;
				}
				finished = true;
				lost("unfinishedUploads");
			};

			http.send(payload);
		} catch (error) {
			fail(false);
		}
	}
}

ModuleRegistry.register("ReplayManager", ReplayManager);
