/**
 * Shared repair helpers for model answers (steps 2, 4 and 5).
 *
 * A model answer is paid for before it is validated, so a value that is invalid but
 * recoverable must not throw the whole answer away. The rules, the same in every step:
 *
 * - Only spelling is normalised (case, surrounding whitespace, and space/underscore/hyphen
 *   separators). No meaning is mapped: "high" is never turned into "verified".
 * - A value that is still not allowed is replaced by the most conservative allowed value —
 *   the one that claims the least. Trust is never raised.
 * - Every replacement is returned as a warning naming the field, the original value and
 *   the replacement.
 * - The strict zod schema runs afterwards and has the last word.
 */

const MAX_SHOWN = 80;

/** A model-supplied value, quoted and shortened for a warning line. */
export function show(value: unknown): string {
	const text = value === undefined ? "nothing" : (JSON.stringify(value) ?? String(value));
	return text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}…` : text;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tryParse(text: string): { ok: true; value: unknown } | { ok: false } {
	try {
		return { ok: true, value: JSON.parse(text) };
	} catch {
		return { ok: false };
	}
}

/**
 * Read the JSON object out of a model answer. Code fences and text before or after the
 * object are tolerated; text that was ignored is reported, since it is part of what was
 * paid for. Throws when no JSON object can be read.
 */
export function parseJsonObject(raw: string, warnings: string[]): Record<string, unknown> {
	const text = raw.replace(/^﻿/, "").trim();
	const candidates: string[] = [text];
	const fenced = text.match(/```(?:json)?[ \t]*\r?\n?([\s\S]*?)```/i);
	if (fenced?.[1] !== undefined) candidates.push(fenced[1].trim());
	const first = text.indexOf("{");
	const last = text.lastIndexOf("}");
	if (first !== -1 && last > first) candidates.push(text.slice(first, last + 1));

	for (const candidate of candidates) {
		const parsed = tryParse(candidate);
		if (!parsed.ok) continue;
		if (!isRecord(parsed.value)) break;
		const ignored = text.replace(candidate, "").replace(/```(?:json)?/gi, "").trim();
		if (ignored.length > 0) {
			warnings.push(`Ignored ${ignored.length} characters of text around the JSON object: ${show(ignored)}`);
		}
		return parsed.value;
	}
	// Re-run the plain parse so the caller gets the parser's own message for the answer as given.
	const value: unknown = JSON.parse(text);
	throw new Error(`Model answer is not a JSON object (got ${Array.isArray(value) ? "an array" : typeof value})`);
}

function spelling(value: string): string {
	return value.toLowerCase().replace(/[\s_-]+/g, "");
}

/** The allowed value that `value` is a respelling of (case, whitespace, separators), if any. */
export function matchEnum<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
	if (typeof value !== "string") return undefined;
	const exact = allowed.find((a) => a === value);
	if (exact !== undefined) return exact;
	const key = spelling(value);
	const matches = allowed.filter((a) => spelling(a) === key);
	return matches.length === 1 ? matches[0] : undefined;
}

/**
 * An enum field: the value itself, a respelling of an allowed value, or `conservative`.
 * Anything other than the exact value is reported.
 */
export function repairEnum<T extends string>(
	value: unknown,
	allowed: readonly T[],
	conservative: T,
	field: string,
	warnings: string[],
): T {
	const matched = matchEnum(value, allowed);
	if (matched === undefined) {
		warnings.push(
			`${field}: ${show(value)} is not one of ${allowed.join("|")}; replaced by ${show(conservative)} (the most conservative value)`,
		);
		return conservative;
	}
	if (matched !== value) warnings.push(`${field}: ${show(value)} read as ${show(matched)}`);
	return matched;
}

/** A list of strings: a missing list becomes empty, a lone string a one-item list, other items are dropped. */
export function repairStringArray(value: unknown, field: string, warnings: string[]): string[] {
	if (typeof value === "string" && value.trim() !== "") {
		warnings.push(`${field}: expected a list, got the single string ${show(value)}; kept as a one-item list`);
		return [value];
	}
	if (!Array.isArray(value)) {
		warnings.push(`${field}: expected a list, got ${show(value)}; replaced by an empty list`);
		return [];
	}
	const kept: string[] = [];
	for (const item of value) {
		if (typeof item === "string") kept.push(item);
		else warnings.push(`${field}: dropped ${show(item)}, which is not a string`);
	}
	return kept;
}

/** An optional string: null and absent mean "not given"; anything else that is not a string is dropped. */
export function repairOptionalString(value: unknown, field: string, warnings: string[]): string | undefined {
	if (value === null || value === undefined) return undefined;
	if (typeof value === "string") return value;
	warnings.push(`${field}: expected text, got ${show(value)}; left out`);
	return undefined;
}
