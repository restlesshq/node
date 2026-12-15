/** `type/subtype+json`, with something on both sides of the slash. */
const JSON_SUFFIX_MEDIA_TYPE = /^[^ \t/]+\/[^ \t/]+\+json$/;

/**
 * Whether a `content-type` names JSON (CONTRACT.md PRIM-036): anything
 * naming `application/json`, plus any media type with the `+json` suffix,
 * such as `application/problem+json`. Body redaction and the `debug`
 * object both use this one test, so a body the SDK edits as JSON is always
 * a body it redacts as JSON.
 */
export function isJsonContentType(contentType: string | undefined): boolean {
  const value = (contentType || "").toLowerCase();
  if (value.includes("application/json")) return true;
  const mediaType = value.split(";")[0]!.replace(/^[ \t]+|[ \t]+$/g, "");
  return JSON_SUFFIX_MEDIA_TYPE.test(mediaType);
}
