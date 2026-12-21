/** Shared helpers for mobile artifact naming. */

/** Turns an app name into a filesystem-safe artifact name. */
export function sanitizeArtifactName(name: string): string {
	return (
		name
			.replace(/[^a-zA-Z0-9._-]+/g, "-")
			.replace(/-+/g, "-")
			.replace(/^-|-$/g, "") || "app"
	);
}
