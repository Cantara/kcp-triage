import { describe, expect, test } from "bun:test";
import { parseSiteProject, toSafeSlug } from "../src/analyzers/project-generator.js";

const base = { claudeMd: "# C", readmeMd: "R", sitemapMd: "S" };

function parse(overrides: Record<string, unknown>) {
	return parseSiteProject(JSON.stringify({ ...base, ...overrides }));
}

describe("toSafeSlug", () => {
	test("leaves safe slugs unchanged", () => {
		for (const name of ["navigate", "order-flow", "Products_API.v2", "a", "trailing_", "v1."]) {
			expect(toSafeSlug(name)).toBe(name);
		}
	});

	test("reduces unsafe names to a slug without separators", () => {
		expect(toSafeSlug("GET /api/v1/devices")).toBe("GET-api-v1-devices");
		expect(toSafeSlug("../../etc/passwd")).toBe("etc-passwd");
		expect(toSafeSlug("..\\..\\windows")).toBe("windows");
		expect(toSafeSlug("Søk etter én vare")).toBe("S-k-etter-en-vare");
		expect(toSafeSlug("a\u0000b")).toBe("a-b");
		expect(toSafeSlug("x".repeat(500))).toHaveLength(80);
	});

	test("returns an empty string when nothing usable is left", () => {
		for (const value of ["", "..", "../", "/", "   ", "---", null, undefined, 42, {}]) {
			expect(toSafeSlug(value)).toBe("");
		}
	});
});

describe("parseSiteProject", () => {
	test("accepts fenced JSON, null unknowns and missing arrays", () => {
		const { project, warnings } = parseSiteProject(`\`\`\`json\n${JSON.stringify({ ...base, unknowns: null })}\n\`\`\``);
		expect(project.skills).toEqual([]);
		expect(project.apis).toEqual([]);
		expect(project.unknowns).toBeUndefined();
		expect(warnings).toEqual([]);
	});

	test("keeps valid names and paths untouched, without warnings", () => {
		const apis = [{ name: "products", path: "apis/products-api.md", content: "# P", confidence: "verified" }];
		const skills = [{ name: "navigate", content: "# N" }];
		const { project, warnings } = parse({ skills, apis });
		expect(project.skills).toEqual(skills);
		expect(project.apis).toEqual(apis);
		expect(warnings).toEqual([]);
	});

	test("replaces an endpoint used as an api path with a file named after the entry", () => {
		const { project, warnings } = parse({
			apis: [{ name: "devices", path: "GET /api/v1/devices", content: "# D", confidence: "inferred" }],
		});
		expect(project.apis[0]?.path).toBe("apis/devices.md");
		expect(warnings).toEqual([
			'API "devices": path "GET /api/v1/devices" is not a file path inside apis/; written as apis/devices.md',
		]);
	});

	test.each([
		"/etc/passwd",
		"../outside.md",
		"apis/../../outside.md",
		"apis/sub/dir.md",
		"apis\\..\\x.md",
		"https://example.com/api",
		"apis/devices.txt",
		"",
		null,
		undefined,
		7,
	])("never lets api path %p through", (path) => {
		const { project } = parse({ apis: [{ name: "devices", path, content: "# D", confidence: "rumor" }] });
		expect(project.apis.map((a) => a.path)).toEqual(["apis/devices.md"]);
	});

	test("renames unsafe skill and api names and says so", () => {
		const { project, warnings } = parse({
			skills: [{ name: "Order Flow", content: "# O" }],
			apis: [{ name: "GET /api/v1/devices", path: "GET /api/v1/devices", content: "# D", confidence: "rumor" }],
		});
		expect(project.skills[0]?.name).toBe("Order-Flow");
		expect(project.apis[0]).toMatchObject({ name: "GET-api-v1-devices", path: "apis/GET-api-v1-devices.md" });
		expect(warnings).toHaveLength(3);
		expect(warnings[0]).toContain('"Order Flow"');
		expect(warnings[0]).toContain("skills/Order-Flow.md");
	});

	test("skips entries with no usable name or content, and entries that would overwrite another", () => {
		const { project, warnings } = parse({
			skills: [
				{ name: "navigate", content: "# first" },
				{ name: "../", content: "# no name" },
				{ name: "search" },
				"not an object",
				{ name: "navigate", content: "# duplicate" },
				{ name: "../navigate", content: "# collides after repair" },
			],
			apis: [
				{ name: "a", path: "apis/shared.md", content: "# first", confidence: "verified" },
				{ name: "b", path: "apis/shared.md", content: "# same file", confidence: "verified" },
				{ name: "a", path: "apis/other.md", content: "# same name", confidence: "verified" },
				{ path: "apis/x.md", content: "# no name", confidence: "verified" },
			],
		});
		expect(project.skills).toEqual([{ name: "navigate", content: "# first" }]);
		expect(project.apis).toEqual([{ name: "a", path: "apis/shared.md", content: "# first", confidence: "verified" }]);
		expect(warnings).toHaveLength(8);
		expect(warnings.every((w) => w.startsWith("Skipped "))).toBe(true);
	});

	test("still rejects output the schema cannot accept", () => {
		expect(() => parseSiteProject(JSON.stringify({ readmeMd: "R", sitemapMd: "S" }))).toThrow();
		expect(() => parseSiteProject("not json")).toThrow();
	});
});
