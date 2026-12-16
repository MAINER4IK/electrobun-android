/**
 * Exact-specifier remapping for `Bun.build`.
 *
 * Bun 1.4.4 (the runtime bundled with this repo) does not accept the `alias`
 * build option, so mobile builds remap imports with a resolver plugin instead.
 * Keys are matched against the import specifier exactly.
 */
export function aliasPlugin(aliases: Record<string, string>): Bun.BunPlugin {
	return {
		name: "electrobun-mobile-alias",
		setup(build: Bun.PluginBuilder) {
			build.onResolve({ filter: /.*/ }, (args) => {
				const replacement = aliases[args.path];
				if (!replacement) return undefined;
				return { path: replacement };
			});
		},
	};
}
