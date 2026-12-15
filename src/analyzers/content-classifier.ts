import type { TaskRouting } from "../orchestration/config.js";
import type { Dispatcher, TaskResult } from "../orchestration/dispatcher.js";
import type { ContentClassification, CrawlResult } from "../schemas/index.js";
import { ContentCategorySchema, ContentClassificationSchema } from "../schemas/index.js";
import { matchEnum, parseJsonObject, repairEnum, repairStringArray, show } from "./model-output.js";

/** A model step's validated result plus what had to be repaired to get there. */
export type WithWarnings<T> = TaskResult<T> & { warnings: string[] };

const SYSTEM_PROMPT = `You are a website content classifier. Given crawl data from a website, classify it into categories and extract key information.

Respond ONLY with a JSON object matching this schema:
{
  "primaryCategory": one of "ecommerce"|"blog"|"news"|"saas"|"portfolio"|"documentation"|"government"|"education"|"social"|"forum"|"other",
  "secondaryCategories": array of zero or more values, each must be one of "ecommerce"|"blog"|"news"|"saas"|"portfolio"|"documentation"|"government"|"education"|"social"|"forum"|"other",
  "confidence": number 0-1,
  "topics": string[],
  "techStack": string[],
  "reasoning": string
}

IMPORTANT: secondaryCategories values MUST come from the same enum as primaryCategory. Do not invent new category names.
No markdown fences. No preamble. Just the JSON object.`;

/**
 * Parse the model's step 2 output, repairing what is invalid but recoverable (see
 * model-output.ts for the rules). A category that is not in the list becomes "other", and
 * a confidence that is not a number from 0 to 1 becomes 0: neither claims more than the
 * model's answer supports.
 */
export function parseClassification(raw: string): { classification: ContentClassification; warnings: string[] } {
	const warnings: string[] = [];
	const obj = parseJsonObject(raw, warnings);
	const categories = ContentCategorySchema.options;

	obj.primaryCategory = repairEnum(obj.primaryCategory, categories, "other", "primaryCategory", warnings);

	const secondary: string[] = [];
	for (const given of repairStringArray(obj.secondaryCategories ?? [], "secondaryCategories", warnings)) {
		const category = matchEnum(given, categories);
		if (category === undefined) {
			warnings.push(`secondaryCategories: dropped ${show(given)}, which is not one of ${categories.join("|")}`);
		} else if (!secondary.includes(category)) {
			secondary.push(category);
		}
	}
	obj.secondaryCategories = secondary;

	const confidence = obj.confidence;
	const numeric = typeof confidence === "string" && confidence.trim() !== "" ? Number(confidence) : confidence;
	if (typeof numeric === "number" && numeric >= 0 && numeric <= 1) {
		obj.confidence = numeric;
	} else {
		// 85 may mean 85 % or may be noise; it is not guessed at.
		warnings.push(`confidence: ${show(confidence)} is not a number from 0 to 1; replaced by 0 (the most conservative value)`);
		obj.confidence = 0;
	}

	obj.topics = repairStringArray(obj.topics, "topics", warnings);
	obj.techStack = repairStringArray(obj.techStack, "techStack", warnings);
	if (typeof obj.reasoning !== "string") {
		warnings.push(`reasoning: expected text, got ${show(obj.reasoning)}; replaced by an empty text`);
		obj.reasoning = "";
	}

	return { classification: ContentClassificationSchema.parse(obj), warnings };
}

export async function classifyContent(
	crawl: CrawlResult,
	dispatcher: Dispatcher,
	routing: TaskRouting,
): Promise<WithWarnings<ContentClassification>> {
	const condensed = {
		domain: crawl.site.domain,
		pageCount: crawl.pages.length,
		pages: crawl.pages.slice(0, 5).map((p) => ({
			url: p.url,
			title: p.title,
			headings: p.headings.slice(0, 10),
			metaTags: p.metaTags,
			bodyPreview: p.bodyTextPreview.slice(0, 500),
		})),
	};

	const result = await dispatcher.dispatch({
		step: "content-classification",
		tier: routing.classify,
		system: SYSTEM_PROMPT,
		prompt: JSON.stringify(condensed, null, 2),
		parse: parseClassification,
	});
	return { ...result, data: result.data.classification, warnings: result.data.warnings };
}
