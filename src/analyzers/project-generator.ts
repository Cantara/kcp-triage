import type { TaskRouting } from "../orchestration/config.js";
import type { Dispatcher, TaskResult } from "../orchestration/dispatcher.js";
import type {
	ContentClassification,
	CrawlResult,
	SecurityAudit,
	SiteProject,
	SiteSynthesis,
} from "../schemas/index.js";
import { ApiEntrySchema, SAFE_API_PATH_REGEX, SAFE_SLUG_REGEX, SiteProjectSchema } from "../schemas/index.js";
import { isRecord, parseJsonObject, repairEnum, repairOptionalString, show } from "./model-output.js";

const SYSTEM_PROMPT = `You are a site documentation generator for the KCP (Knowledge Context Protocol) system. Given triage data about a website — crawl results, content classification, security audit, and synthesis — generate a set of project files that will orient an LLM agent to work with this site effectively.

Scale output to site complexity:
- Simple read-only sites (blogs, docs): minimal skills, no API docs, brief CLAUDE.md
- Interactive sites (e-commerce, SaaS): detailed skills per workflow, API inventory, auth docs
- API-first sites: comprehensive API docs with endpoints, params, response shapes

Respond ONLY with a JSON object matching this schema:
{
  "claudeMd": string (Markdown — site orientation for LLM: identity, interaction model, allowed ops, navigation, APIs summary, tech stack, rate limits, skills list),
  "readmeMd": string (Markdown — human-readable project card, 5-15 lines),
  "sitemapMd": string (Markdown — site sections, URL patterns, navigation flows),
  "skills": [{"name": string, "content": string}] (site-specific skill files — only include skills relevant to this site type; "name" is a filename slug such as "order-flow": letters, digits and hyphens only, no spaces or slashes),
  "apis": [{"name": string, "path": string, "content": string, "confidence": "verified"|"inferred"|"rumor"}] (API inventory — empty array if no APIs found; "confidence" is exactly one of those three lowercase words: "verified" = the endpoint was observed answering in the crawl data, "inferred" = strong indirect evidence such as links, scripts or documentation, "rumor" = a guess — never "high", "medium", "low" or a number; "name" is a filename slug such as "products-api"; "path" is the FILE the entry is written to, always "apis/<name>.md" — never an endpoint, HTTP method or URL; endpoints, methods and parameters belong in "content"),
  "unknowns": string | null (suspected but unverified features/APIs with evidence and verification steps — null if none)
}

Guidelines for CLAUDE.md:
- Start with site identity (domain, title, what it is)
- Interaction model: read-only / authenticated / api-first / cms
- Allowed operations: distinguish between three levels:
  1. "Always allowed" — reading, browsing, searching (no user auth needed)
  2. "With user authorization" — adding to cart, starting checkout, submitting forms (agent may do this when explicitly instructed by user, but MUST stop before payment/irreversible actions)
  3. "Never do" — completing payment, deleting data, bypassing auth
- Navigation: URL patterns, key entry points
- Tech stack: detected frameworks/CMS
- If APIs exist: summary table pointing to apis/ directory
- Rate limiting note: be polite, respect robots.txt crawl-delay
- List available skills — IMPORTANT: the skill names listed here MUST exactly match the "name" field in the skills array (these become filenames like skills/<name>.md)

Guidelines for skills:
- Each skill should be a focused how-to for one operation
- Always include a "navigate" skill
- Only add skills that match what the site actually supports
- For blogs: navigate (archive, labels, posts)
- For e-commerce: MUST include an "order-flow" skill documenting the full purchase path (browse → select → add to cart → checkout → STOP before payment). Document each step, what inputs are needed, what the expected UI/API responses are. Note where the agent must stop and hand off to the human.
- For transit/travel sites: include a "plan-trip" skill documenting how to search routes, interpret results, and understand the journey options
- For SaaS/API: navigate, authenticate, api-usage
- For sites with separate subdomains or SPAs (e.g., a journey planner, applicant portal, cart system): document how to access and use these even if they weren't directly crawled

Guidelines for unknowns:
- Each entry: what's suspected, evidence, likelihood (low/medium/high), how to verify. This likelihood wording is for the "unknowns" text only; the "confidence" field of an "apis" entry takes only "verified", "inferred" or "rumor"
- IMPORTANT: If the site has separate subdomains or SPAs (e.g., SPA journey planners, separate portals), these almost certainly have backend APIs. Document these in "unknowns" as suspected backend APIs with notes on how to investigate (e.g., "check browser network tab", "inspect XHR calls")
- Include unknowns even for read-only informational sites if they link to interactive subdomains

No markdown fences around the JSON. No preamble. Just the JSON object.`;

/** Step 5 result: the validated project plus what had to be repaired or dropped to get there. */
export type GeneratedSiteProject = TaskResult<SiteProject> & { warnings: string[] };

const MAX_SLUG_LENGTH = 80;

/**
 * Reduce a model-supplied name to a safe filename slug, or "" when nothing usable is left.
 * A name that is already a safe slug of reasonable length is returned unchanged.
 */
export function toSafeSlug(value: unknown): string {
	if (typeof value !== "string") return "";
	if (value.length <= MAX_SLUG_LENGTH && SAFE_SLUG_REGEX.test(value)) return value;
	const slug = value
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/[^a-zA-Z0-9._-]+/g, "-")
		.replace(/^[^a-zA-Z0-9]+/, "")
		.slice(0, MAX_SLUG_LENGTH)
		.replace(/[-._]+$/, "");
	return SAFE_SLUG_REGEX.test(slug) ? slug : "";
}

/**
 * Parse the model's step 5 output.
 *
 * Names and paths in it become filenames and manifest entries, and the model does not
 * reliably follow the naming rules (a real run returned an endpoint, "GET /api/v1/devices",
 * as an api entry's `path`). One such entry must not throw away the whole generation —
 * and the paid call behind it — so entries are repaired here, before schema validation:
 * a safe filename is derived from the entry's name, and an entry with no usable name or
 * content, or one that would overwrite an earlier entry, is skipped. Every repair and
 * skip is returned as a warning. The strict schema still has the last word.
 *
 * The same goes for the other fields (see model-output.ts for the rules). An api entry's
 * `confidence` that is not verified|inferred|rumor — a real run aborted on two of them —
 * becomes "rumor", the lowest of the three: an entry whose evidence level is unreadable
 * must not be presented as better founded than a guess. The three top-level documents
 * (claudeMd, readmeMd, sitemapMd) are not repaired: there is nothing honest to put there.
 */
export function parseSiteProject(raw: string): { project: SiteProject; warnings: string[] } {
	const warnings: string[] = [];
	const obj = parseJsonObject(raw, warnings);
	obj.agentsMd = repairOptionalString(obj.agentsMd, "agentsMd", warnings);
	// LLM may return null for optional fields — coerce to undefined
	if (obj.unknowns === null) obj.unknowns = undefined;
	if (obj.unknowns !== undefined && typeof obj.unknowns !== "string") {
		// The prompt describes unknowns as entries, so a list comes back at times. Nothing is
		// dropped: the structure is written into unknowns.md as it was given.
		warnings.push(`unknowns: expected Markdown text, got ${show(obj.unknowns)}; written to unknowns.md as a JSON block`);
		obj.unknowns = `\`\`\`json\n${JSON.stringify(obj.unknowns, null, 2)}\n\`\`\`\n`;
	}
	for (const field of ["skills", "apis"] as const) {
		if (obj[field] !== undefined && !Array.isArray(obj[field])) {
			warnings.push(`${field}: expected a list, got ${show(obj[field])}; replaced by an empty list`);
		}
	}

	const skills: unknown[] = [];
	const skillNames = new Set<string>();
	for (const [i, skill] of (Array.isArray(obj.skills) ? obj.skills : []).entries()) {
		const given = isRecord(skill) ? skill.name : undefined;
		const name = toSafeSlug(given);
		if (!isRecord(skill) || name === "" || typeof skill.content !== "string") {
			warnings.push(`Skipped skill #${i + 1} (${JSON.stringify(given)}): no usable name or content`);
			continue;
		}
		if (skillNames.has(name)) {
			warnings.push(`Skipped skill #${i + 1} (${JSON.stringify(given)}): skills/${name}.md is already taken`);
			continue;
		}
		if (name !== given) {
			warnings.push(
				`Skill ${JSON.stringify(given)} is not a safe filename; written as skills/${name}.md (CLAUDE.md may still list the old name)`,
			);
		}
		skillNames.add(name);
		skills.push({ ...skill, name });
	}
	obj.skills = skills;

	const apis: unknown[] = [];
	const apiNames = new Set<string>();
	const apiPaths = new Set<string>();
	for (const [i, api] of (Array.isArray(obj.apis) ? obj.apis : []).entries()) {
		const given = isRecord(api) ? api.name : undefined;
		const name = toSafeSlug(given);
		if (!isRecord(api) || name === "" || typeof api.content !== "string") {
			warnings.push(`Skipped API #${i + 1} (${JSON.stringify(given)}): no usable name or content`);
			continue;
		}
		// A path that already is a file inside apis/ is kept; anything else (an endpoint,
		// a URL, an absolute or escaping path) is replaced by a file named after the entry.
		const givenPathIsFile = typeof api.path === "string" && SAFE_API_PATH_REGEX.test(api.path);
		const path: string = givenPathIsFile ? (api.path as string) : `apis/${name}.md`;
		if (apiNames.has(name) || apiPaths.has(path)) {
			warnings.push(`Skipped API #${i + 1} (${JSON.stringify(given)}): its name or file ${path} is already taken`);
			continue;
		}
		if (name !== given) {
			warnings.push(`API ${JSON.stringify(given)} is not a safe name; renamed to ${JSON.stringify(name)}`);
		}
		if (!givenPathIsFile) {
			warnings.push(
				`API ${JSON.stringify(name)}: path ${JSON.stringify(api.path)} is not a file path inside apis/; written as ${path}`,
			);
		}
		const confidence = repairEnum(
			api.confidence,
			ApiEntrySchema.shape.confidence.options,
			"rumor",
			`API ${JSON.stringify(name)} confidence`,
			warnings,
		);
		apiNames.add(name);
		apiPaths.add(path);
		apis.push({ ...api, name, path, confidence });
	}
	obj.apis = apis;

	return { project: SiteProjectSchema.parse(obj), warnings };
}

export async function generateSiteProject(
	crawl: CrawlResult,
	classification: ContentClassification,
	security: SecurityAudit,
	synthesis: SiteSynthesis,
	dispatcher: Dispatcher,
	routing: TaskRouting,
): Promise<GeneratedSiteProject> {
	const input = {
		domain: crawl.site.domain,
		url: crawl.site.url,
		title: crawl.site.title,
		description: crawl.site.description,
		language: crawl.site.language,
		classification: {
			primary: classification.primaryCategory,
			secondary: classification.secondaryCategories,
			topics: classification.topics,
			techStack: classification.techStack,
			reasoning: classification.reasoning,
		},
		synthesis: {
			narrative: synthesis.narrative,
			interactionModel: synthesis.interactionModel,
			keyCapabilities: synthesis.keyCapabilities,
			apiEndpoints: synthesis.apiEndpoints,
			authentication: synthesis.authentication,
		},
		security: {
			grade: security.overallGrade,
			transport: {
				httpRedirectsToHttps: security.transport.httpRedirectsToHttps,
				httpStatusCode: security.transport.httpStatusCode,
				redirectLocation: security.transport.redirectLocation,
			},
			missingHeaders: security.headers
				.filter((h) => h.grade === "fail")
				.map((h) => h.header),
			vulnerabilities: security.vulnerabilities,
		},
		crawl: {
			pageCount: crawl.pages.length,
			robotsTxt: crawl.robotsTxt?.slice(0, 500),
			sitemapUrls: crawl.sitemapUrls,
			pages: crawl.pages.slice(0, 10).map((p) => ({
				url: p.url,
				title: p.title,
				headings: p.headings.slice(0, 5),
				bodyPreview: p.bodyTextPreview.slice(0, 300),
				links: p.links
					.slice(0, 15)
					.map((l) => ({ href: l.href, text: l.text })),
			})),
		},
	};

	const result = await dispatcher.dispatch({
		step: "project-generation",
		tier: routing.generate,
		system: SYSTEM_PROMPT,
		prompt: JSON.stringify(input, null, 2),
		maxTokens: 32768,
		parse: parseSiteProject,
	});
	return { ...result, data: result.data.project, warnings: result.data.warnings };
}
