import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import type { ModelTier, OrchestratorConfig } from "./config.js";
import { MODEL_IDS } from "./config.js";

export interface TaskResult<T> {
	data: T;
	model: string;
	/** Wall-clock time of all attempts together. */
	durationMs: number;
	/** Tokens of all attempts together: an unusable answer was paid for too. */
	tokenUsage: { input: number; output: number };
	/** Number of model calls made for this step: 1, or 2 when the first answer was unusable. */
	attempts: number;
	/** Files holding the unusable answers of earlier attempts (empty when the first answer was usable). */
	rawAnswerFiles: string[];
}

export interface DispatcherOptions {
	/** Folder that receives a model answer which could not be parsed or validated. */
	rawDir?: string;
}

/** A model step whose answer could not be used. The answer itself is in `rawAnswerFile`. */
export class ModelStepError extends Error {
	constructor(
		message: string,
		readonly step: string,
		readonly rawAnswerFile: string | undefined,
		options?: { cause?: unknown },
	) {
		super(message, options);
		this.name = "ModelStepError";
	}
}

/** One retry: a second answer to the same question is often usable, a third call is not worth paying for unseen. */
const MAX_ATTEMPTS = 2;

function describeError(error: unknown): { name: string; message: string; issues?: unknown } {
	if (error instanceof Error) {
		const issues = (error as { issues?: unknown }).issues;
		return { name: error.name, message: error.message, ...(issues !== undefined ? { issues } : {}) };
	}
	return { name: "Error", message: String(error) };
}

export class Dispatcher {
	private client: Anthropic;
	private rawDir: string | undefined;
	private secrets: string[];

	constructor(config: OrchestratorConfig, options: DispatcherOptions = {}) {
		const apiKey = config.apiKey ?? process.env.ANTHROPIC_API_KEY;
		this.client = new Anthropic({ apiKey });
		this.rawDir = options.rawDir;
		this.secrets = [config.apiKey, process.env.ANTHROPIC_API_KEY].filter(
			(s): s is string => typeof s === "string" && s.length > 0,
		);
	}

	/** Remove the API key from text that is about to be written or printed. */
	private redact(text: string): string {
		let out = text;
		for (const secret of this.secrets) out = out.split(secret).join("[redacted]");
		return out;
	}

	/**
	 * Keep an unusable model answer. The file holds the answer and its bookkeeping only —
	 * never the request, the configuration or any header — and the API key is removed from
	 * it should it ever appear in the answer or the error text.
	 */
	private async saveRawAnswer(record: {
		step: string;
		model: string;
		attempt: number;
		stopReason: string | null;
		tokenUsage: { input: number; output: number };
		error: unknown;
		rawAnswer: string;
	}): Promise<string | undefined> {
		if (this.rawDir === undefined) return undefined;
		const savedAt = new Date().toISOString();
		const file = join(this.rawDir, `${record.step}-${savedAt.replace(/[:.]/g, "-")}-attempt${record.attempt}.json`);
		const body = JSON.stringify({ ...record, savedAt, error: describeError(record.error) }, null, 2);
		try {
			await mkdir(this.rawDir, { recursive: true });
			await writeFile(file, this.redact(body));
			return file;
		} catch (saveError) {
			console.warn(`  ⚠ ${record.step}: could not save the raw model answer to ${file}: ${describeError(saveError).message}`);
			return undefined;
		}
	}

	private async callModel(model: string, maxTokens: number, system: string, prompt: string) {
		const request = { model, max_tokens: maxTokens, system, messages: [{ role: "user" as const, content: prompt }] };
		// Use streaming for large token limits to avoid SDK timeout errors
		const response =
			maxTokens > 8192
				? await this.client.messages.stream(request).finalMessage()
				: await this.client.messages.create(request);
		const text = response.content
			.filter((block): block is Anthropic.TextBlock => block.type === "text")
			.map((block) => block.text)
			.join("\n");
		return {
			text,
			stopReason: response.stop_reason,
			usage: { input: response.usage.input_tokens, output: response.usage.output_tokens },
		};
	}

	/**
	 * Run one model step. An answer that `parse` rejects (not JSON, or not valid against
	 * the step's schema) is saved to `rawDir` before anything else happens, so a paid
	 * answer is never lost; the step is then asked once more, unless the answer was cut
	 * off at the token limit, where the same request would be cut off again.
	 */
	async dispatch<T>(opts: {
		/** Step name: used in console lines, in the report and in the name of a saved raw answer. */
		step: string;
		tier: ModelTier;
		system: string;
		prompt: string;
		parse: (raw: string) => T;
		maxTokens?: number;
	}): Promise<TaskResult<T>> {
		const model = MODEL_IDS[opts.tier];
		const maxTokens = opts.maxTokens ?? 4096;
		const start = performance.now();
		const tokenUsage = { input: 0, output: 0 };
		const rawAnswerFiles: string[] = [];

		for (let attempt = 1; ; attempt++) {
			const answer = await this.callModel(model, maxTokens, opts.system, opts.prompt);
			tokenUsage.input += answer.usage.input;
			tokenUsage.output += answer.usage.output;

			try {
				const data = opts.parse(answer.text);
				return { data, model, durationMs: Math.round(performance.now() - start), tokenUsage, attempts: attempt, rawAnswerFiles };
			} catch (error) {
				const file = await this.saveRawAnswer({
					step: opts.step,
					model,
					attempt,
					stopReason: answer.stopReason,
					tokenUsage: answer.usage,
					error,
					rawAnswer: answer.text,
				});
				if (file !== undefined) rawAnswerFiles.push(file);
				const where = file !== undefined ? `raw answer saved to ${file}` : "raw answer NOT saved";
				const reason = this.redact(describeError(error).message);
				console.warn(
					`\n  ⚠ ${opts.step}: the model answer could not be used (${model}, ${answer.usage.input} input / ${answer.usage.output} output tokens); ${where}`,
				);

				const truncated = answer.stopReason === "max_tokens";
				if (attempt < MAX_ATTEMPTS && !truncated) {
					console.warn(`  ↻ ${opts.step}: retry ${attempt} of ${MAX_ATTEMPTS - 1} — asking the model once more`);
					continue;
				}
				const why = truncated
					? `the answer was cut off at the token limit (stop reason max_tokens, limit ${maxTokens}), so it was not retried`
					: `no usable answer after ${attempt} attempts`;
				console.warn(`  ✖ ${opts.step}: ${why}`);
				throw new ModelStepError(`${opts.step}: ${why}; ${where}. ${reason}`, opts.step, file, { cause: error });
			}
		}
	}
}
