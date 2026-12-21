// Pure helpers behind Settings → Inbound webhooks (card ce4b3b31): the create form's client-side
// validation, the signing-secret generator, and the endpoint URL. No React, no runtime imports, so the
// hermetic unit test (test/inbound-webhooks.mjs) can load this file directly.
//
// The limits below MIRROR packages/daemon/src/webhooks/store.ts (`WEBHOOK_ENDPOINT_NAME_MAX`,
// `WEBHOOK_ENDPOINT_SECRET_MAX`, `validateWebhookEndpointInput`) and gateway/server.ts's mode↔target
// check. The daemon re-validates everything; this mirror only turns a 400/404 into an inline message.
import type { WebhookSourceType } from "@loom/shared";

export const WEBHOOK_NAME_MAX = 200;
export const WEBHOOK_SECRET_MAX = 8192;

export type WebhookMode = "wake" | "spawn";
/** Generate a secret in the browser, or paste one a provider issued (Stripe always issues its own). */
export type SecretSource = "generate" | "paste";

export interface WebhookDraft {
  name: string;
  sourceType: WebhookSourceType;
  mode: WebhookMode;
  targetSessionId: string;
  agentId: string;
  secretSource: SecretSource;
  pastedSecret: string;
}

export type WebhookDraftErrors = Partial<Record<"name" | "target" | "secret", string>>;

/** Stripe signs with a secret its dashboard issues, so a generated one could never verify. */
export function defaultSecretSource(sourceType: WebhookSourceType): SecretSource {
  return sourceType === "stripe" ? "paste" : "generate";
}

export function emptyWebhookDraft(): WebhookDraft {
  return { name: "", sourceType: "generic", mode: "wake", targetSessionId: "", agentId: "", secretSource: "generate", pastedSecret: "" };
}

/** Field-keyed errors; an empty object means the draft can be submitted. */
export function validateWebhookDraft(d: WebhookDraft): WebhookDraftErrors {
  const errors: WebhookDraftErrors = {};
  const name = d.name.trim();
  if (!name) errors.name = "Name the endpoint so you can tell it apart later.";
  else if (name.length > WEBHOOK_NAME_MAX) errors.name = `Keep the name to ${WEBHOOK_NAME_MAX} characters or fewer.`;

  if (d.mode === "wake" && !d.targetSessionId) errors.target = "Pick the session this endpoint wakes.";
  if (d.mode === "spawn" && !d.agentId) errors.target = "Pick the agent this endpoint spawns.";

  if (d.secretSource === "paste") {
    const secret = d.pastedSecret.trim();
    if (!secret) errors.secret = "Paste the signing secret, or switch to Generate.";
    else if (secret.length > WEBHOOK_SECRET_MAX) errors.secret = `The secret can be at most ${WEBHOOK_SECRET_MAX} characters.`;
    else if (d.sourceType === "stripe" && !secret.startsWith("whsec_")) errors.secret = "A Stripe signing secret starts with whsec_. Copy it from the Stripe dashboard.";
  } else if (d.sourceType === "stripe") {
    errors.secret = "Stripe issues its own signing secret. Paste it from the Stripe dashboard.";
  }
  return errors;
}

function toHex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** A fresh 256-bit signing secret. Standard Webhooks expects `whsec_<base64>` (the daemon strips the
 *  prefix and base64-decodes it); every other scheme uses the string as the HMAC key, so plain hex is the
 *  easiest thing to paste into a sender. `random` is a test seam; it defaults to the Web Crypto CSPRNG. */
export function generateWebhookSecret(
  sourceType: WebhookSourceType,
  random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n)),
): string {
  const bytes = random(32);
  return sourceType === "standard" ? `whsec_${toBase64(bytes)}` : toHex(bytes);
}

/** The full public URL a sender POSTs to. `origin` is the origin that serves the daemon's routes. */
export function webhookUrl(origin: string, path: string): string {
  return `${origin.replace(/\/+$/, "")}/hooks/${encodeURIComponent(path)}`;
}

/** The REST create body. `secret` is passed in rather than read from the draft so a generated secret
 *  exists only for the one call that needs it. */
export function webhookCreateBody(d: WebhookDraft, secret: string): {
  name: string; sourceType: WebhookSourceType; secret: string; mode: WebhookMode; targetSessionId?: string; agentId?: string;
} {
  return {
    name: d.name.trim(),
    sourceType: d.sourceType,
    secret: secret.trim(),
    mode: d.mode,
    ...(d.mode === "wake" ? { targetSessionId: d.targetSessionId } : { agentId: d.agentId }),
  };
}
