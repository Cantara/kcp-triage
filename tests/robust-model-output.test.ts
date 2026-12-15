import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { GOOD_PROJECT, type StubAnswer, stub } from "./helpers/stub-model.js";

/**
 * A real run must finish, and a paid model answer must never be lost.
 *
 * Regression: two real runs aborted after all three paid model calls. The second died in
 * step 5 with a ZodError: apis[0].confidence and apis[1].confidence were not one of
 * verified|inferred|rumor. What the model actually wrote is unknown, because the tool kept
 * no copy of the answer.
 *
 * No network beyond a local Bun.serve, no API key: the Anthropic SDK is stubbed
 * (tests/helpers/stub-model.ts) and the real dispatcher and parsers run.
 */

const { runPipeline } = await import("../src/commands/run.js");

const API_KEY = "sk-ant-test-0123456789-not-a-real-key";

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

interface RunOutcome {
	dir: string;
	logs: string;
	error: Error | undefined;
}

async function run(answers: Partial<Record<"classify" | "synthesize" | "generate", StubAnswer[]>>): Promise<RunOutcome> {
	const dir = await mkdtemp(join(tmpdir(), "kcp-triage-robust-"));
	tempDirs.push(dir);
	const configPath = join(dir, "triage.config.json");
	await writeFile(
		configPath,
		JSON.stringify({
			targetUrl: `http://localhost:${server.port}/`,
			apiKey: API_KEY,
			maxCrawlPages: 1,
			politenessDelayMs: 0,
			requestTimeoutMs: 5000,
		}),
	);
	stub.reset();
	Object.assign(stub.answers, answers);

	const lines: string[] = [];
	const capture = (...args: unknown[]) => {
		lines.push(args.map(String).join(" "));
	};
	const original = { log: console.log, warn: console.warn, error: console.error };
	console.log = capture;
	console.warn = capture;
	console.error = capture;
	let error: Error | undefined;
	try {
		await runPipeline(configPath, { dryRun: false });
	} catch (e) {
		error = e as Error;
	} finally {
		console.log = original.log;
		console.warn = original.warn;
		console.error = original.error;
	}
	return { dir, logs: lines.join("\n"), error };
}

async function readReport(dir: string) {
	return JSON.parse(await readFile(join(dir, "triage-report.json"), "utf-8"));
}

function callsOf(step: string): number {
	return stub.calls.filter((c) => c.step === step).length;
}

const project = (overrides: Record<string, unknown>) =>
	JSON.stringify({ ...JSON.parse(GOOD_PROJECT), ...overrides });

describe("step 5: api confidence outside the enum", () => {
	test("an unknown confidence label finishes the run at the lowest trust, with a warning", async () => {
		const { dir, logs, error } = await run({
			generate: [
				project({
					apis: [
						{ name: "devices", path: "apis/devices.md", content: "# D", confidence: "high" },
						{ name: "users", path: "apis/users.md", content: "# U", confidence: "medium" },
						{ name: "orders", path: "apis/orders.md", content: "# O" },
					],
				}),
			],
		});

		expect(error).toBeUndefined();
		expect(existsSync(join(dir, "knowledge.yaml"))).toBe(true);
		expect(existsSync(join(dir, "triage-log.yaml"))).toBe(true);
		expect(callsOf("generate")).toBe(1);

		const report = await readReport(dir);
		const warnings: string[] = report.warnings;
		// Field, original value and replacement are all named.
		expect(warnings.some((w) => w.includes("devices") && w.includes("confidence") && w.includes('"high"') && w.includes('"rumor"'))).toBe(true);
		expect(warnings.some((w) => w.includes("users") && w.includes('"medium"') && w.includes('"rumor"'))).toBe(true);
		expect(warnings.some((w) => w.includes("orders") && w.includes("confidence") && w.includes('"rumor"'))).toBe(true);
		expect(logs).toContain('"high"');

		// Trust was not upgraded: nothing became "verified" (the only level the manifest treats as critical).
		const manifest = YAML.parse(await readFile(join(dir, "knowledge.yaml"), "utf-8"));
		const apiUnits = manifest.units.filter((u: { id: string }) => u.id.startsWith("api-"));
		expect(apiUnits).toHaveLength(3);
		for (const unit of apiUnits) expect(JSON.stringify(unit)).not.toContain("critical");
	});

	test("case and whitespace variants of a valid label keep their meaning", async () => {
		const { dir, error } = await run({
			generate: [
				project({
					apis: [
						{ name: "a", path: "apis/a.md", content: "# A", confidence: " Verified " },
						{ name: "b", path: "apis/b.md", content: "# B", confidence: "INFERRED" },
						{ name: "c", path: "apis/c.md", content: "# C", confidence: "rumor" },
					],
				}),
			],
		});
		expect(error).toBeUndefined();
		const manifest = await readFile(join(dir, "knowledge.yaml"), "utf-8");
		expect(manifest).toContain("critical"); // "a" stayed verified
		const report = await readReport(dir);
		// The exact label needs no warning; the two respelled ones are reported.
		expect(report.warnings).toHaveLength(2);
	});
});

describe("steps 2 and 4: recoverable answers", () => {
	test("code fences, a preamble and off-enum values do not abort the run", async () => {
		const classification = {
			primaryCategory: "E-Commerce",
			secondaryCategories: ["Blog", "marketplace"],
			confidence: "0.8",
			techStack: "nginx",
			reasoning: "stub",
		};
		const synthesis = {
			narrative: "A stub site.",
			apiEndpoints: null,
			authentication: { type: "none" },
			keyCapabilities: ["browse", 7],
			interactionModel: "hybrid",
		};
		const { dir, logs, error } = await run({
			classify: [`Here is the classification:\n\`\`\`json\n${JSON.stringify(classification, null, 2)}\n\`\`\`\nLet me know if you need more.`],
			synthesize: [`\`\`\`json\n${JSON.stringify(synthesis)}\n\`\`\``],
		});

		expect(error).toBeUndefined();
		expect(callsOf("classify")).toBe(1);
		expect(callsOf("synthesize")).toBe(1);

		const report = await readReport(dir);
		expect(report.classification.primaryCategory).toBe("ecommerce");
		expect(report.classification.secondaryCategories).toEqual(["blog"]);
		expect(report.classification.confidence).toBe(0.8);
		expect(report.classification.topics).toEqual([]);
		expect(report.classification.techStack).toEqual(["nginx"]);
		expect(report.synthesis.interactionModel).toBe("unknown");
		expect(report.synthesis.apiEndpoints).toEqual([]);
		expect(report.synthesis.authentication).toBeUndefined();
		expect(report.synthesis.keyCapabilities).toEqual(["browse"]);

		const warnings: string[] = report.warnings;
		expect(warnings.some((w) => w.includes("interactionModel") && w.includes('"hybrid"') && w.includes('"unknown"'))).toBe(true);
		expect(warnings.some((w) => w.includes("secondaryCategories") && w.includes('"marketplace"'))).toBe(true);
		expect(warnings.some((w) => w.includes("topics"))).toBe(true);
		expect(logs).toContain('"hybrid"');
		// Nothing was unusable, so nothing was saved.
		expect(existsSync(join(dir, "raw"))).toBe(false);
	});

	test("an unknown category or an out-of-range confidence falls to the least-claiming value", async () => {
		const { dir, error } = await run({
			classify: [
				JSON.stringify({
					primaryCategory: "fintech",
					secondaryCategories: [],
					confidence: 85,
					topics: [],
					techStack: [],
					reasoning: "stub",
				}),
			],
		});
		expect(error).toBeUndefined();
		const report = await readReport(dir);
		expect(report.classification.primaryCategory).toBe("other");
		expect(report.classification.confidence).toBe(0);
		expect(report.warnings.some((w: string) => w.includes("primaryCategory") && w.includes('"fintech"') && w.includes('"other"'))).toBe(true);
		expect(report.warnings.some((w: string) => w.includes("confidence") && w.includes("85"))).toBe(true);
	});
});

describe("an unusable model answer is kept, and the step is retried once", () => {
	test("two unusable answers: both are saved before the run fails, with no API key in them", async () => {
		const garbage = `I could not produce JSON. By the way the key is ${API_KEY}.`;
		const { dir, logs, error } = await run({ generate: [garbage] });

		expect(error).toBeDefined();
		expect(callsOf("generate")).toBe(2); // one retry, not more
		expect(existsSync(join(dir, "triage-report.json"))).toBe(false);

		const files = (await readdir(join(dir, "raw"))).sort();
		expect(files).toHaveLength(2);
		for (const file of files) {
			expect(file).toMatch(/^project-generation-.*\.json$/);
			expect(logs).toContain(file);
			const text = await readFile(join(dir, "raw", file), "utf-8");
			expect(text).not.toContain(API_KEY);
			const saved = JSON.parse(text);
			expect(saved.step).toBe("project-generation");
			expect(saved.rawAnswer).toContain("I could not produce JSON");
			expect(saved.error.message.length).toBeGreaterThan(0);
			expect(saved.tokenUsage).toEqual({ input: 10, output: 20 });
			// Only the answer and its bookkeeping: no prompt, no configuration.
			expect(Object.keys(saved).sort()).toEqual(
				["attempt", "error", "model", "rawAnswer", "savedAt", "step", "stopReason", "tokenUsage"].sort(),
			);
		}
		expect(logs).toMatch(/retry/i);
		expect(error?.message).toContain(files[1] as string);
		expect(logs).not.toContain(API_KEY);
		expect(error?.message).not.toContain(API_KEY);
	});

	test("a schema failure (not only a JSON failure) is saved too", async () => {
		const { dir, error } = await run({ synthesize: [JSON.stringify({ apiEndpoints: [], keyCapabilities: [] })] });
		expect(error).toBeDefined();
		expect(callsOf("synthesize")).toBe(2);
		expect(callsOf("generate")).toBe(0);
		const files = await readdir(join(dir, "raw"));
		expect(files).toHaveLength(2);
		const saved = JSON.parse(await readFile(join(dir, "raw", files[0] as string), "utf-8"));
		expect(saved.step).toBe("site-synthesis");
		expect(saved.error.message).toContain("narrative");
	});

	test("an unusable answer followed by a usable one finishes the run and says so", async () => {
		const { dir, logs, error } = await run({
			generate: [{ text: "not json", input: 100, output: 7 }, { text: GOOD_PROJECT, input: 100, output: 50 }],
		});

		expect(error).toBeUndefined();
		expect(callsOf("generate")).toBe(2);
		expect(await readdir(join(dir, "raw"))).toHaveLength(1);
		expect(logs).toMatch(/retry/i);

		const report = await readReport(dir);
		const task = report.orchestrationMeta.delegatedTasks.find((t: { task: string }) => t.task === "project-generation");
		expect(task.attempts).toBe(2);
		expect(task.tokenUsage).toEqual({ input: 200, output: 57 }); // both paid calls are counted
		expect(report.warnings.some((w: string) => w.includes("project-generation") && w.includes("raw/"))).toBe(true);
	});

	test("an answer cut off at the token limit is saved but not retried", async () => {
		const { dir, logs, error } = await run({
			generate: [{ text: '{"claudeMd": "# Stub", "readmeMd": "cut off he', stopReason: "max_tokens" }],
		});
		expect(error).toBeDefined();
		expect(callsOf("generate")).toBe(1);
		expect(await readdir(join(dir, "raw"))).toHaveLength(1);
		expect(logs).toContain("max_tokens");
	});
});

describe("token counts and model names", () => {
	test("each model step prints its model and its input/output tokens; the report carries them", async () => {
		const { dir, logs, error } = await run({
			classify: [{ text: stub.answers.classify[0] as string, input: 111, output: 22 }],
			synthesize: [{ text: stub.answers.synthesize[0] as string, input: 333, output: 44 }],
			generate: [{ text: GOOD_PROJECT, input: 555, output: 66 }],
		});
		expect(error).toBeUndefined();
		expect(logs).toMatch(/claude-sonnet[^\n]*111[^\n]*22/);
		expect(logs).toMatch(/claude-sonnet[^\n]*333[^\n]*44/);
		expect(logs).toMatch(/claude-haiku[^\n]*555[^\n]*66/);
		expect(logs).not.toMatch(/\$|USD|cost/i);

		const report = await readReport(dir);
		expect(report.orchestrationMeta.delegatedTasks.map((t: { tokenUsage: unknown }) => t.tokenUsage)).toEqual([
			{ input: 111, output: 22 },
			{ input: 333, output: 44 },
			{ input: 555, output: 66 },
		]);
		expect(report.warnings).toBeUndefined();
	});
});

describe("answer parsing details", () => {
	test("unknowns given as a list is written out in full, with a warning", async () => {
		const unknowns = [{ suspected: "search API", likelihood: "medium" }];
		const { dir, error } = await run({ generate: [project({ unknowns })] });
		expect(error).toBeUndefined();
		const written = await readFile(join(dir, "unknowns.md"), "utf-8");
		expect(written).toContain('"suspected": "search API"');
		expect((await readReport(dir)).warnings.some((w: string) => w.startsWith("unknowns:"))).toBe(true);
	});

	test("text around the JSON object is tolerated and reported; a non-object answer is not", async () => {
		const { parseJsonObject } = await import("../src/analyzers/model-output.js");
		const warnings: string[] = [];
		expect(parseJsonObject('Sure!\n{"a": "x } y"}\nDone.', warnings)).toEqual({ a: "x } y" });
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("Sure!");

		const clean: string[] = [];
		expect(parseJsonObject('```json\n{"a": 1}\n```', clean)).toEqual({ a: 1 });
		expect(parseJsonObject(' {"a": 1} ', clean)).toEqual({ a: 1 });
		expect(clean).toEqual([]);

		expect(() => parseJsonObject("[1, 2]", [])).toThrow("not a JSON object");
		expect(() => parseJsonObject("no json here", [])).toThrow();
	});

	test("an enum value is only respelled, never mapped by meaning", async () => {
		const { matchEnum } = await import("../src/analyzers/model-output.js");
		const levels = ["verified", "inferred", "rumor"] as const;
		expect(matchEnum("Verified", levels)).toBe("verified");
		expect(matchEnum(" RUMOR\n", levels)).toBe("rumor");
		for (const other of ["high", "confirmed", "certain", "verified!", "", 1, null, undefined, ["verified"]]) {
			expect(matchEnum(other, levels)).toBeUndefined();
		}
		expect(matchEnum("Read Only", ["read-only", "api-first"] as const)).toBe("read-only");
		expect(matchEnum("api_first", ["read-only", "api-first"] as const)).toBe("api-first");
	});
});
