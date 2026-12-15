import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";

/**
 * End-to-end run of the pipeline with no network beyond a local Bun.serve and no API key:
 * the dispatcher module is replaced by a stub that feeds canned model text through the
 * real `parse` callback of each step, so the generated-file handling is exercised exactly
 * as in a real run.
 *
 * Regression: a real run's step 5 returned an api entry whose `path` was an endpoint
 * ("GET /api/v1/devices"). That aborted the run before the manifest, the report and the
 * triage log were written.
 */

let projectJson = "";

mock.module("../src/orchestration/dispatcher.js", () => ({
	Dispatcher: class {
		async dispatch<T>(opts: { system: string; parse: (raw: string) => T }) {
			let raw: string;
			if (opts.system.includes("website content classifier")) {
				raw = JSON.stringify({
					primaryCategory: "saas",
					secondaryCategories: [],
					confidence: 0.9,
					topics: ["devices"],
					techStack: [],
					reasoning: "stub",
				});
			} else if (opts.system.includes("web service analyst")) {
				raw = JSON.stringify({
					narrative: "A stub site.",
					apiEndpoints: ["GET /api/v1/devices"],
					authentication: null,
					keyCapabilities: [],
					interactionModel: "api-first",
				});
			} else {
				raw = projectJson;
			}
			return { data: opts.parse(raw), model: "stub-model", durationMs: 1, tokenUsage: { input: 10, output: 20 } };
		}
	},
}));

const { runPipeline } = await import("../src/commands/run.js");

let server: ReturnType<typeof Bun.serve>;
const tempDirs: string[] = [];

beforeAll(() => {
	server = Bun.serve({
		port: 0,
		fetch() {
			return new Response("<!doctype html><html><head><title>Stub</title></head><body><h1>Stub</h1></body></html>", {
				headers: { "content-type": "text/html; charset=utf-8" },
			});
		},
	});
});

afterAll(async () => {
	server.stop(true);
	for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

async function runWith(project: unknown): Promise<{ dir: string; logs: string }> {
	const dir = await mkdtemp(join(tmpdir(), "kcp-triage-run-"));
	tempDirs.push(dir);
	const configPath = join(dir, "triage.config.json");
	await writeFile(
		configPath,
		JSON.stringify({
			targetUrl: `http://localhost:${server.port}/`,
			apiKey: "not-a-real-key",
			maxCrawlPages: 1,
			politenessDelayMs: 0,
			requestTimeoutMs: 5000,
		}),
	);
	projectJson = JSON.stringify(project);

	const lines: string[] = [];
	const capture = (...args: unknown[]) => {
		lines.push(args.map(String).join(" "));
	};
	const original = { log: console.log, warn: console.warn };
	console.log = capture;
	console.warn = capture;
	try {
		await runPipeline(configPath, { dryRun: false });
	} finally {
		console.log = original.log;
		console.warn = original.warn;
	}
	return { dir, logs: lines.join("\n") };
}

const baseProject = {
	claudeMd: "# Stub",
	readmeMd: "Stub",
	sitemapMd: "- /",
	unknowns: null,
};

describe("runPipeline with model-supplied names and paths", () => {
	test("an api entry whose path is an endpoint does not abort the run", async () => {
		const { dir, logs } = await runWith({
			...baseProject,
			skills: [{ name: "navigate", content: "# Navigate" }],
			apis: [
				{
					name: "devices",
					path: "GET /api/v1/devices",
					content: "# Devices\n\nGET /api/v1/devices",
					confidence: "inferred",
				},
			],
		});

		// Steps 6 to 8 ran.
		expect(existsSync(join(dir, "knowledge.yaml"))).toBe(true);
		expect(existsSync(join(dir, "triage-report.json"))).toBe(true);
		expect(existsSync(join(dir, "triage-log.yaml"))).toBe(true);

		// The entry is kept under a safe, derived filename inside apis/.
		expect(await readdir(join(dir, "apis"))).toEqual(["devices.md"]);
		expect(await readFile(join(dir, "apis", "devices.md"), "utf-8")).toContain("GET /api/v1/devices");
		expect(existsSync(join(dir, "GET "))).toBe(false);

		// The manifest points at the file that was actually written.
		const manifest = YAML.parse(await readFile(join(dir, "knowledge.yaml"), "utf-8"));
		const unit = manifest.units.find((u: { id: string }) => u.id === "api-devices");
		expect(unit.path).toBe("apis/devices.md");

		// The repair is visible: console, report and triage log.
		expect(logs).toContain("GET /api/v1/devices");
		const report = JSON.parse(await readFile(join(dir, "triage-report.json"), "utf-8"));
		expect(report.warnings).toHaveLength(1);
		expect(report.warnings[0]).toContain("GET /api/v1/devices");
		expect(report.warnings[0]).toContain("apis/devices.md");
		const log = YAML.parse(await readFile(join(dir, "triage-log.yaml"), "utf-8"));
		expect(log.entries[0].problems).toEqual(report.warnings);
	});

	test("hostile or unusable names never escape the output folder and never abort the run", async () => {
		const { dir } = await runWith({
			...baseProject,
			skills: [
				{ name: "navigate", content: "# Navigate" },
				{ name: "../../escape", content: "# Escape" },
				{ name: "Order Flow", content: "# Order flow" },
				{ name: "../", content: "# Nothing usable" },
			],
			apis: [
				{ name: "../../etc/passwd", path: "/etc/passwd", content: "# x", confidence: "rumor" },
				{ name: "ok", path: "apis/../../outside.md", content: "# y", confidence: "rumor" },
			],
		});

		expect((await readdir(join(dir, "skills"))).sort()).toEqual(["Order-Flow.md", "escape.md", "navigate.md"]);
		expect((await readdir(join(dir, "apis"))).sort()).toEqual(["etc-passwd.md", "ok.md"]);
		expect(existsSync(join(dir, "..", "outside.md"))).toBe(false);
		expect(existsSync(join(dir, "..", "..", "escape.md"))).toBe(false);

		const report = JSON.parse(await readFile(join(dir, "triage-report.json"), "utf-8"));
		expect(report.warnings.length).toBeGreaterThanOrEqual(5);
		expect(existsSync(join(dir, "knowledge.yaml"))).toBe(true);
		expect(existsSync(join(dir, "triage-log.yaml"))).toBe(true);
	});

	test("a clean project produces no warnings and keeps its names and paths", async () => {
		const { dir } = await runWith({
			...baseProject,
			skills: [{ name: "navigate", content: "# Navigate" }],
			apis: [{ name: "products-api", path: "apis/products-api.md", content: "# P", confidence: "verified" }],
		});

		expect(await readdir(join(dir, "skills"))).toEqual(["navigate.md"]);
		expect(await readdir(join(dir, "apis"))).toEqual(["products-api.md"]);
		const report = JSON.parse(await readFile(join(dir, "triage-report.json"), "utf-8"));
		expect(report.warnings).toBeUndefined();
	});
});
