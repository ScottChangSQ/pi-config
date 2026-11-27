/**
 * Token estimation shared by the extension cores.
 *
 * Matches pi's own convention (`Math.ceil(chars / 4)`, see
 * dist/core/compaction/compaction.js estimateTokens) so a threshold expressed
 * here means the same number pi reports for the same text.
 *
 * Caveat: `chars/4` under-counts CJK (roughly 1 token per 1-1.5 chars), so for
 * Chinese documents the effective size is larger than the estimate. Budgets
 * below are sized with that slack in mind.
 */

export function estimateTextTokens(text: string): number {
	return Math.ceil(text.length / 4);
}
