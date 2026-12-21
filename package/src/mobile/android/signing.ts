import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { MobileBuildError, type AndroidSigningConfig } from "../types.js";

/** Environment variable names that may carry release signing material. */
export const SIGNING_ENV = {
	keystore: "ELECTROBUN_ANDROID_KEYSTORE",
	storePassword: "ELECTROBUN_ANDROID_STORE_PASSWORD",
	keyAlias: "ELECTROBUN_ANDROID_KEY_ALIAS",
	keyPassword: "ELECTROBUN_ANDROID_KEY_PASSWORD",
} as const;

export interface ResolvedAndroidSigning {
	/** Absolute keystore path. */
	keystore: string;
	keyAlias: string;
	storePassword: string;
	keyPassword: string;
	/** Where the keystore path came from, never includes secrets. */
	source: "config" | "environment";
}

export interface ResolveAndroidSigningInput {
	signing?: AndroidSigningConfig;
	root: string;
	env?: NodeJS.ProcessEnv;
	/** Raise when the configured keystore is missing (builds do, generation does not). */
	requireKeystore?: boolean;
}

/**
 * Resolves release signing material from `build.android.signing` and the
 * environment.
 *
 * Precedence is environment over config for the keystore path, alias and
 * passwords so CI can sign without editing the project. Passwords are only
 * returned in memory: callers hand them to apksigner/Gradle through the child
 * environment so they never appear in a command line or a log.
 */
export function resolveAndroidSigning(
	input: ResolveAndroidSigningInput,
): ResolvedAndroidSigning | undefined {
	const env = input.env ?? process.env;
	const config = input.signing;
	const envKeystore = env[SIGNING_ENV.keystore];
	const envAlias = env[SIGNING_ENV.keyAlias];
	if (!config && !envKeystore) return undefined;

	const rawKeystore = envKeystore || config?.keystore;
	if (!rawKeystore) return undefined;
	const keystore = isAbsolute(rawKeystore) ? rawKeystore : resolve(input.root, rawKeystore);

	const keyAlias = envAlias || config?.keyAlias;
	if (!keyAlias) {
		throw new MobileBuildError(
			"invalid-config",
			"Release signing needs a key alias.",
			[
				`Set build.android.signing.keyAlias or export ${SIGNING_ENV.keyAlias}.`,
			],
		);
	}

	const storePassword =
		config?.storePassword || env[SIGNING_ENV.storePassword] || "";
	if (!storePassword) {
		throw new MobileBuildError(
			"invalid-config",
			"Release signing needs a keystore password.",
			[
				`Export ${SIGNING_ENV.storePassword} (preferred) or set build.android.signing.storePassword.`,
			],
		);
	}
	const keyPassword =
		config?.keyPassword || env[SIGNING_ENV.keyPassword] || storePassword;

	if (input.requireKeystore !== false && !existsSync(keystore)) {
		throw new MobileBuildError(
			"invalid-config",
			`build.android.signing.keystore does not exist: ${rawKeystore}`,
			["Point it at a JKS or PKCS12 keystore (see the Android signing docs)."],
		);
	}

	return {
		keystore,
		keyAlias,
		storePassword,
		keyPassword,
		source: envKeystore ? "environment" : "config",
	};
}

/**
 * Environment for `apksigner`. The tool reads `env:` password references, so
 * the secret never appears in the command line.
 */
export function apksignerEnvironment(
	signing: Pick<ResolvedAndroidSigning, "storePassword" | "keyPassword">,
	base: Record<string, string> = {},
): Record<string, string> {
	return {
		...base,
		[SIGNING_ENV.storePassword]: signing.storePassword,
		[SIGNING_ENV.keyPassword]: signing.keyPassword,
	};
}

/** Environment for the generated Gradle project's signingConfig. */
export function gradleSigningEnvironment(
	signing: Pick<ResolvedAndroidSigning, "storePassword" | "keyPassword">,
	base: Record<string, string> = {},
): Record<string, string> {
	return apksignerEnvironment(signing, base);
}