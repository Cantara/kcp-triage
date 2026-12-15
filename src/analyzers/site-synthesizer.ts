import type { TaskRouting } from "../orchestration/config.js";
import type { Dispatcher } from "../orchestration/dispatcher.js";
import type {
	ContentClassification,
	CrawlResult,
	SecurityAudit,
	SiteSynthesis,
} from "../schemas/index.js";
import { SiteSynthesisSchema } from "../schemas/index.js";
import type { WithWarnings } from "./content-classifier.js";
import { parseJsonObject, repairEnum, repairOptionalString, repairStringArray } from "./model-output.js";

const SYSTEM_PROMPT = `You are a web service analyst. Given crawl data, content classification, and security audit results for a website, produce a structured synthesis for an AI agent that needs to understand and interact with this site.

Respond ONLY with a JSON object matching this schema:
{
  "narrative": string (2-4 sentence description of the site, its purpose, and audience),
  "apiEndpoints": string[] (any discovered API endpoints or service URLs — empty array if none found),
  "authentication": string | null (detected auth method or null),
  "keyCapabilities": string[] (3-7 key things this site does),
  "interactionModel": one of "read-only"|"authenticated"|"api-first"|"cms"|"unknown"
}

No markdown fences. No preamble. Just the JSON object.`;

/**
 * Parse the model's step 4 output, repairing what is invalid but recoverable (see
 * model-output.ts for the rules). An interaction model that is not in the list becomes
 * "unknown". A missing narrative is not repaired: there is nothing honest to put there.
 */
export function parseSynthesis(raw: string): { synthesis: SiteSynthesis; warnings: string[] } {
	const warnings: string[] = [];
	const obj = parseJsonObject(raw, warnings);
	obj.apiEndpoints = repairStringArray(obj.apiEndpoints, "apiEndpoints", warnings);
	obj.keyCapabilities = repairStringArray(obj.keyCapabilities, "keyCapabilities", warnings);
	// LLM may return null for optional fields — coerce to undefined
	obj.authentication = repairOptionalString(obj.authentication, "authentication", warnings);
	obj.interactionModel = repairEnum(
		obj.interactionModel,
		SiteSynthesisSchema.shape.interactionModel.options,
		"unknown",
		"interactionModel",
		warnings,
	);
	return { synthesis: SiteSynthesisSchema.parse(obj), warnings };
}

export async function synthesizeSite(
	crawl: CrawlResult,
	classification: ContentClassification,
	security: SecurityAudit,
	dispatcher: Dispatcher,
	routing: TaskRouting,
): Promise<WithWarnings<SiteSynthesis>> {
	const input = {
		domain: crawl.site.domain,
		title: crawl.site.title,
		description: crawl.site.description,
		pageCount: crawl.pages.length,
		primaryCategory: classification.primaryCategory,
		topics: classification.topics,
		techStack: classification.techStack,
		classificationReasoning: classification.reasoning,
		securityGrade: security.overallGrade,
		securityTransport: {
			httpRedirectsToHttps: security.transport.httpRedirectsToHttps,
			httpStatusCode: security.transport.httpStatusCode,
			redirectLocation: security.transport.redirectLocation,
			vulnerabilities: security.vulnerabilities,
		},
		pages: crawl.pages.slice(0, 8).map((p) => ({
			url: p.url,
			title: p.title,
			headings: p.headings.slice(0, 8),
			bodyPreview: p.bodyTextPreview.slice(0, 400),
		})),
	};

	const result = await dispatcher.dispatch({
		step: "site-synthesis",
		tier: routing.synthesize,
		system: SYSTEM_PROMPT,
		prompt: JSON.stringify(input, null, 2),
		parse: parseSynthesis,
	});
	return { ...result, data: result.data.synthesis, warnings: result.data.warnings };
}
