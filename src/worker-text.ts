/**
 * Panel messages become instructions for a coding agent: drop control and
 * bidirectional-override characters, which can make what a person sees
 * differ from what the agent reads.
 */
export function cleanText(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
    .trim()
    .slice(0, 2000);
}
