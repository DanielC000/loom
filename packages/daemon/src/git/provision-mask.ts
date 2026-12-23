/**
 * What text from a worktree, a folder above it or a package manager loses before it reaches a log line. Masking
 * is best-effort and follows the Rust port's `provision/mask.rs`: URL userinfo, `_authToken=`-style values and a
 * `token=` query parameter. NOT recognised: a bare token, a `Bearer` header, a `key: value` or JSON form, an
 * `NPM_TOKEN=`-style variable, userinfo holding a space, a line break, `/`, `?` or `#`, a percent-encoded URL.
 */

/** Controls, line separators and bidirectional overrides: each can forge or disguise what a line says. */
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
/** {@link CONTROLS} but the tab and the line feed, for text that is several lines. */
const CONTROLS_IN_LINES = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
/** A whole CSI or OSC terminal sequence, 7-bit or 8-bit. Neither runs past the end of its line. */
const SEQUENCES = /(?:\u001b\[|\u009b)[ -?]*[@-~]?|(?:\u001b\]|\u009d)[^\n\u0007\u001b\u009c]*(?:\u001b\\?|[\u0007\u009c])?/g;
/** A key, the `=`, and any quote; then the value. `&` ends a query parameter, and may be part of a password. */
const VALUES = [
  /((?:_authToken|_auth|_password)[ \t]*=[ \t"']*)[^\s"']+/gi,
  /([?&]token[ \t]*=[ \t"']*)[^\s"'&]+/gi,
];

/** `//user:pass@host`, with a scheme or without, as `//***@host`: the userinfo is everything before the LAST
 *  `@` of the authority. A quote does not end an authority: managers print passwords holding one. */
function maskUserinfo(text: string): string {
  return text.split("//").map((part, at) => {
    if (at === 0) return part;
    const end = part.search(/[\s/?#]/);
    const sign = part.slice(0, end < 0 ? part.length : end).lastIndexOf("@");
    return sign < 0 ? part : `***${part.slice(sign)}`;
  }).join("//");
}

const maskCredentials = (text: string): string =>
  VALUES.reduce((masked, value) => masked.replace(value, "$1***"), maskUserinfo(text));

/** One line, such as a file name: no control character, no credential. */
export function scrub(text: string): string {
  return maskCredentials(text.replace(CONTROLS, ""));
}

/** A child's output or an error text: its lines are kept. Sequences and controls go BEFORE the masking, since a
 *  colour code inside a key or a URL would hide it. */
export function scrubLines(text: string): string {
  return maskCredentials(text.replace(SEQUENCES, "").replace(/\r\n?/g, "\n").replace(CONTROLS_IN_LINES, ""));
}
