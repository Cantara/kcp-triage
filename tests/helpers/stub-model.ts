import { mock } from "bun:test";

/**
 * Replaces the Anthropic SDK with a stub, so the real Dispatcher (answer parsing, saving of
 * unusable answers, the one retry, token accounting) runs in tests with no network and no
 * API key. Bun keeps a module mock for the whole test process, so every test file that runs
 * the pipeline shares this one stub instead of installing its own.
 *
 * Each step has a queue of answers: call N gets answer N, and the last answer repeats.
 */
export type StepName = "classify" | "synthesize" | "generate";
export type StubAnswer = string | { text: string; stopReason?: string; input?: number; output?: number };

export const GOOD_CLASSIFICATION = JSON.stringify({
	primaryCategory: "saas",
	secondaryCategories: [],
	confidence: 0.9,
	topics: ["devices"],
	techStack: [],
	reasoning: "stub",
});

export const GOOD_SYNTHESIS = JSON.stringify({
	narrative: "A stub site.",
	apiEndpoints: ["GET /api/v1/devices"],
	authentication: null,
	keyCapabilities: [],
	interactionModel: "api-first",
});

export const GOOD_PROJECT = JSON.stringify({
	claudeMd: "# Stub",
	readmeMd: "Stub",
	sitemapMd: "- /",
	skills: [{ name: "navigate", content: "# Navigate" }],
	apis: [],
	unknowns: null,
});

export const stub: {
	answers: Record<StepName, StubAnswer[]>;
	calls: { step: StepName; model: string; apiKey: unknown }[];
	reset(): void;
} = {
	answers: { classify: [], synthesize: [], generate: [] },
	calls: [],
	reset() {
		this.answers = { classify: [GOOD_CLASSIFICATION], synthesize: [GOOD_SYNTHESIS], generate: [GOOD_PROJECT] };
		this.calls = [];
	},
};
stub.reset();

function stepOf(system: string): StepName {
	if (system.includes("website content classifier")) return "classify";
	if (system.includes("web service analyst")) return "synthesize";
	return "generate";
}

mock.module("@anthropic-ai/sdk", () => ({
	default: class {
		private apiKey: unknown;
		constructor(opts: { apiKey?: unknown }) {
			this.apiKey = opts?.apiKey;
		}
		private answer(req: { model: string; system: string }) {
			const step = stepOf(req.system);
			const seen = stub.calls.filter((c) => c.step === step).length;
			stub.calls.push({ step, model: req.model, apiKey: this.apiKey });
			const queue = stub.answers[step];
			const picked = queue[Math.min(seen, queue.length - 1)] ?? "";
			const a = typeof picked === "string" ? { text: picked } : picked;
			return {
				content: [{ type: "text", text: a.text }],
				stop_reason: a.stopReason ?? "end_turn",
				usage: { input_tokens: a.input ?? 10, output_tokens: a.output ?? 20 },
			};
		}
		messages = {
			create: async (req: { model: string; system: string }) => this.answer(req),
			stream: (req: { model: string; system: string }) => ({ finalMessage: async () => this.answer(req) }),
		};
	},
}));
