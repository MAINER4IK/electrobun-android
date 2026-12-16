import {
	BrowserView,
	BrowserWindow,
	Utils,
	type RPCSchema,
} from "electrobun/main";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";

type Mode = "focus" | "short" | "long";

type Session = {
	id: string;
	mode: Mode;
	seconds: number;
	finishedAt: string;
};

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
	bun: RPCSchema<{
		requests: {
			getState: {
				params: {};
				response: { stats: Stats; info: AppInfo };
			};
			recordSession: {
				params: { mode: Mode; seconds: number };
				response: { stats: Stats; info: AppInfo };
			};
			clearToday: {
				params: {};
				response: { stats: Stats; info: AppInfo };
			};
		};
		messages: {};
	}>;
	webview: RPCSchema<{
		requests: {};
		messages: {};
	}>;
};

const APP_NAME = "Focus";
const APP_VERSION = "0.1.0";
const dataDir = Utils.paths.userData;
const dataFile = join(dataDir, "focus-sessions.json");

function localDay(iso: string): string {
	const date = new Date(iso);
	const month = `${date.getMonth() + 1}`.padStart(2, "0");
	const day = `${date.getDate()}`.padStart(2, "0");
	return `${date.getFullYear()}-${month}-${day}`;
}

function todayKey(): string {
	return localDay(new Date().toISOString());
}

function readSessions(): Session[] {
	if (!existsSync(dataFile)) return [];
	try {
		const parsed = JSON.parse(readFileSync(dataFile, "utf-8")) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((entry): entry is Session => {
			if (!entry || typeof entry !== "object") return false;
			const value = entry as Record<string, unknown>;
			return (
				typeof value["id"] === "string" &&
				typeof value["mode"] === "string" &&
				typeof value["seconds"] === "number" &&
				typeof value["finishedAt"] === "string"
			);
		});
	} catch {
		return [];
	}
}

function writeSessions(sessions: Session[]): void {
	if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
	writeFileSync(dataFile, JSON.stringify(sessions, null, 2), "utf-8");
}

function focusDays(sessions: Session[]): Set<string> {
	const days = new Set<string>();
	for (const session of sessions) {
		if (session.mode === "focus") days.add(localDay(session.finishedAt));
	}
	return days;
}

function computeStreak(days: Set<string>): number {
	if (days.size === 0) return 0;
	const cursor = new Date();
	if (!days.has(todayKey())) {
		// A day without focus does not break the streak until it is over.
		cursor.setDate(cursor.getDate() - 1);
	}
	let streak = 0;
	for (;;) {
		const key = localDay(cursor.toISOString());
		if (!days.has(key)) break;
		streak += 1;
		cursor.setDate(cursor.getDate() - 1);
	}
	return streak;
}

function summarize(): { stats: Stats; info: AppInfo } {
	const sessions = readSessions();
	const today = todayKey();
	const focusSessions = sessions.filter((session) => session.mode === "focus");
	const todayFocus = focusSessions.filter(
		(session) => localDay(session.finishedAt) === today,
	);
	const totalSeconds = focusSessions.reduce(
		(sum, session) => sum + session.seconds,
		0,
	);
	const todaySeconds = todayFocus.reduce(
		(sum, session) => sum + session.seconds,
		0,
	);

	return {
		stats: {
			todayFocusMinutes: Math.round(todaySeconds / 60),
			todaySessions: todayFocus.length,
			totalSessions: focusSessions.length,
			totalFocusMinutes: Math.round(totalSeconds / 60),
			streakDays: computeStreak(focusDays(sessions)),
		},
		info: {
			appName: APP_NAME,
			appVersion: APP_VERSION,
			platform: process.platform,
			arch: process.arch,
			dataFile,
		},
	};
}

const focusRPC = BrowserView.defineRPC<FocusRPC>({
	maxRequestTime: 5000,
	handlers: {
		requests: {
			getState: () => summarize(),
			recordSession: ({ mode, seconds }) => {
				const sessions = readSessions();
				sessions.push({
					id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
					mode,
					seconds: Math.max(1, Math.round(seconds)),
					finishedAt: new Date().toISOString(),
				});
				writeSessions(sessions);
				return summarize();
			},
			clearToday: () => {
				const today = todayKey();
				writeSessions(
					readSessions().filter(
						(session) => localDay(session.finishedAt) !== today,
					),
				);
				return summarize();
			},
		},
		messages: {},
	},
});

new BrowserWindow({
	title: "Focus",
	url: "views://mainview/index.html",
	rpc: focusRPC,
	frame: {
		width: 940,
		height: 660,
		x: 180,
		y: 120,
	},
});

console.log(`[focus] window created; sessions live in ${dataFile}`);
