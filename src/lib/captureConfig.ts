/**
 * Resolves `capture.bodies` from the settings file and the constructor
 * option. Normative spec: CONTRACT.md section 12.2 (`CAPTURE`).
 */

export interface CaptureConfig {
  /** `false` uploads no request or response body. Default `true`. */
  bodies?: boolean;
}

// Anything but an absent value or a literal `true` turns bodies off: a typo
// in a privacy setting must not send data the customer meant to keep.
function contribution(value: unknown, source: string, warnings: string[]): boolean {
  if (value === undefined) return true;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    warnings.push(`capture in ${source} is not an object; bodies are off`);
    return false;
  }
  const bodies = (value as { bodies?: unknown }).bodies;
  if (bodies === undefined || bodies === true) return true;
  if (bodies !== false) {
    warnings.push(`capture.bodies in ${source} is not a boolean; bodies are off`);
  }
  return false;
}

/**
 * CAPTURE-001, CAPTURE-002. Unlike sampling, neither source overrides the
 * other: bodies are sent only when both allow it. Never throws.
 */
export function resolveCaptureBodies(
  fromSettings: unknown,
  fromOptions: unknown,
): { bodies: boolean; warnings: string[] } {
  const warnings: string[] = [];
  const settings = contribution(fromSettings, ".restless/settings.json", warnings);
  const options = contribution(fromOptions, "the restless() options", warnings);
  return { bodies: settings && options, warnings };
}
