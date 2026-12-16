import Electrobun, { Electroview } from "electrobun/view";

type Mode = "focus" | "short" | "long";

type Stats = {
	todayFocusMinutes: number;
	todaySessions: number;
	totalSessions: number;
	totalFocusMinutes: number;
	streakDays: number;
};

type AppInfo = {
	appName: string;
	appVersion: string;
	platform: string;
	arch: string;
	dataFile: string;
};

type FocusRPC = {
	bun: {
		requests: {
			getState: { params: {}; response: { stats: Stats; info: AppInfo } };
			recordSession: {
				params: { mode: Mode; seconds: number };
				response: { stats: Stats; info: AppInfo };
			};
			clearToday: { params: {}; response: { stats: Stats; info: AppInfo } };
		};
		messages: {};
	};
	webview: {
		requests: {};
		messages: {};
	};
};

const rpc = Electroview.defineRPC<FocusRPC>({
	maxRequestTime: 10000,
	handlers: { requests: {}, messages: {} },
});

const electrobun = new Electrobun.Electroview({ rpc });

const DURATIONS: Record<Mode, number> = {
	focus: 25 * 60,
	short: 5 * 60,
	long: 15 * 60,
};

const MODE_LABELS: Record<Mode, string> = {
	focus: "Focus",
	short: "Short break",
	long: "Long break",
};

const ring = document.querySelector<SVGCircleElement>("#ring")!;
const timeLabel = document.getElementById("time") as HTMLDivElement;
const modeLabel = document.getElementById("mode-label") as HTMLDivElement;
const startButton = document.getElementById("start") as HTMLButtonElement;
const resetButton = document.getElementById("reset") as HTMLButtonElement;
const clearButton = document.getElementById("clear") as HTMLButtonElement;
const modeButtons = Array.from(
	document.querySelectorAll<HTMLButtonElement>("button[data-mode]"),
);
const todayMinutes = document.getElementById("today-minutes") as HTMLSpanElement;
const todaySessions = document.getElementById("today-sessions") as HTMLSpanElement;
const totalSessions = document.getElementById("total-sessions") as HTMLSpanElement;
const streak = document.getElementById("streak") as HTMLSpanElement;
const dots = document.getElementById("dots") as HTMLDivElement;
const platformBadge = document.getElementById("platform") as HTMLSpanElement;
const dataPath = document.getElementById("data-path") as HTMLSpanElement;
const toast = document.getElementById("toast") as HTMLDivElement;

const circumfence = 2 * Math.PI * 118;
ring.style.strokeDasharray = `${circumfence}`;

let mode: Mode = "focus";
let duration = DURATIONS[mode];
let remaining = duration;
let endsAt: number | null = null;
let ticker: number | null = null;

function formatClock(seconds: number): string {
	const total = Math.max(0, Math.ceil(seconds));
	const minutes = Math.floor(total / 60);
	const rest = total % 60;
	return `${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
}

function renderClock(): void {
	timeLabel.textContent = formatClock(remaining);
	const progress = Math.min(1, Math.max(0, 1 - remaining / duration));
	ring.style.strokeDashoffset = `${circumfence * progress}`;
	document.title = `${formatClock(remaining)} · ${MODE_LABELS[mode]}`;
}

function renderStats(stats: Stats, info: AppInfo): void {
	todayMinutes.textContent = String(stats.todayFocusMinutes);
	todaySessions.textContent = String(stats.todaySessions);
	totalSessions.textContent = String(stats.totalSessions);
	streak.textContent = String(stats.streakDays);
	platformBadge.textContent = `${info.platform} · ${info.arch} · v${info.appVersion}`;
	dataPath.textContent = info.dataFile;
	dots.replaceChildren();
	const shown = Math.min(stats.todaySessions, 12);
	for (let index = 0; index < 12; index += 1) {
		const dot = document.createElement("span");
		dot.className = index < shown ? "dot filled" : "dot";
		dots.appendChild(dot);
	}
}

function showToast(message: string): void {
	toast.textContent = message;
	toast.classList.add("visible");
	window.setTimeout(() => toast.classList.remove("visible"), 2600);
}

function beep(): void {
	try {
		const context = new AudioContext();
		const oscillator = context.createOscillator();
		const gain = context.createGain();
		oscillator.type = "sine";
		oscillator.frequency.value = 660;
		gain.gain.setValueAtTime(0.0001, context.currentTime);
		gain.gain.exponentialRampToValueAtTime(0.25, context.currentTime + 0.02);
		gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 0.6);
		oscillator.connect(gain).connect(context.destination);
		oscillator.start();
		oscillator.stop(context.currentTime + 0.65);
		oscillator.addEventListener("ended", () => void context.close());
	} catch {
		// Audio is best-effort; the timer still works without it.
	}
}

function stopTicker(): void {
	if (ticker !== null) {
		window.clearInterval(ticker);
		ticker = null;
	}
	endsAt = null;
}

async function refresh(): Promise<void> {
	const state = await electrobun.rpc!.request.getState({});
	renderStats(state.stats, state.info);
}

async function finish(): Promise<void> {
	const finishedMode = mode;
	stopTicker();
	remaining = 0;
	renderClock();
	beep();
	startButton.textContent = "Start";
	try {
		if (finishedMode === "focus") {
			const state = await electrobun.rpc!.request.recordSession({
				mode: finishedMode,
				seconds: DURATIONS[finishedMode],
			});
			renderStats(state.stats, state.info);
			showToast("Focus session saved. Time for a break.");
		} else {
			showToast("Break finished. Ready for the next round?");
		}
		await refresh();
	} catch {
		showToast("Timer finished, but the session was not saved.");
	}
	remaining = duration;
	renderClock();
}

function tick(): void {
	if (endsAt === null) return;
	remaining = Math.max(0, (endsAt - Date.now()) / 1000);
	renderClock();
	if (remaining <= 0) void finish();
}

function start(): void {
	if (ticker !== null) {
		// Pause
		stopTicker();
		startButton.textContent = "Resume";
		return;
	}
	if (remaining <= 0) remaining = duration;
	endsAt = Date.now() + remaining * 1000;
	ticker = window.setInterval(tick, 200);
	startButton.textContent = "Pause";
}

function reset(): void {
	stopTicker();
	remaining = duration;
	startButton.textContent = "Start";
	renderClock();
}

function setMode(next: Mode): void {
	mode = next;
	duration = DURATIONS[next];
	stopTicker();
	remaining = duration;
	startButton.textContent = "Start";
	modeLabel.textContent = MODE_LABELS[next];
	for (const button of modeButtons) {
		button.classList.toggle("active", button.dataset["mode"] === next);
	}
	document.body.dataset["mode"] = next;
	renderClock();
}

startButton.addEventListener("click", start);
resetButton.addEventListener("click", reset);
clearButton.addEventListener("click", () => {
	void (async () => {
		const state = await electrobun.rpc!.request.clearToday({});
		renderStats(state.stats, state.info);
		showToast("Today's sessions were removed.");
	})();
});

for (const button of modeButtons) {
	button.addEventListener("click", () => {
		const next = button.dataset["mode"];
		if (next === "focus" || next === "short" || next === "long") setMode(next);
	});
}

window.addEventListener("keydown", (event) => {
	if (event.target instanceof HTMLInputElement) return;
	if (event.code === "Space") {
		event.preventDefault();
		start();
	} else if (event.key.toLowerCase() === "r") {
		reset();
	} else if (event.key === "1") setMode("focus");
	else if (event.key === "2") setMode("short");
	else if (event.key === "3") setMode("long");
});

// Background webviews throttle timers, so catch up as soon as the window is
// visible again instead of waiting for the next tick.
document.addEventListener("visibilitychange", () => {
	if (!document.hidden) tick();
});
window.addEventListener("focus", () => tick());

setMode("focus");
void refresh();
