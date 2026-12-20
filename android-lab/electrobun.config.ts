export default {
	app: {
		name: "Electrobun Android Lab",
		identifier: "dev.electrobun.androidlab",
		version: "0.1.0",
	},
	build: {
		bun: {
			entrypoint: "src/bun/index.ts",
		},
		views: {
			mainview: {
				entrypoint: "src/mainview/index.ts",
			},
		},
		copy: {
			"src/mainview/index.html": "views/mainview/index.html",
		},
		android: {
			displayName: "Electrobun Android Lab",
			packageId: "dev.electrobun.androidlab",
			minSdk: 24,
			targetSdk: 35,
			orientation: "portrait",
			abis: ["x86_64"],
		},
	},
};
