export default {
	electrobun: {
		version: "2.0.7",
	},
	scripts: {
		start: ["hutch", "electrobun", "dev"],
		dev: ["hutch", "electrobun", "dev", "--watch"],
		build: ["hutch", "electrobun", "build", "--env=stable"],
		"build:dev": ["hutch", "electrobun", "build", "--env=dev"],
	},
};
