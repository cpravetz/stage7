const FALLBACK_CONTEXT_WINDOW = 0;

export function toNumber(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? parseFloat(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

// Gateways disagree on pricing metadata, and a missing price is not the same as a
// zero price. Getting this wrong makes paid models look free, which silently
// defeats the free-only and budget filters in ModelRouter.
//
//   OpenRouter : pricing: { prompt: "0.0000025" }        (USD per token)
//   Requesty   : input_price: 0.00000174                  (USD per token)
//                pricing: [{ prompt_tokens_threshold, input_price, output_price }]
//
// Both forms are USD per token, so costPer1kTokens is the value x 1000.
//
// Returns null when the catalogue entry carries no pricing, so the caller can tell
// "unpriced" apart from "genuinely zero". Collapsing the two here is what lets a
// metered provider masquerade as free.
export function readCostPer1kTokens(model: Record<string, unknown>): number | null {
  const pricing = model.pricing;
  let per1k: number | null = null;

  if (Array.isArray(pricing) && pricing.length > 0) {
    const tier = (pricing[0] || {}) as Record<string, unknown>;
    const raw = toNumber(tier.input_price) ?? toNumber(tier.prompt);
    if (raw !== null) per1k = raw * 1000;
  } else if (pricing && typeof pricing === 'object') {
    const raw = toNumber((pricing as Record<string, unknown>).prompt);
    if (raw !== null) per1k = raw * 1000;
  }

  // Flat field wins when present; authoritative on gateways that publish both.
  const flat = toNumber(model.input_price);
  if (flat !== null) per1k = flat * 1000;

  return per1k;
}

export function readContextWindow(model: Record<string, unknown>): number {
  for (const candidate of [model.context_length, model.context_window, model.max_input_tokens]) {
    const n = toNumber(candidate);
    if (n !== null && n > 0) return n;
  }
  return FALLBACK_CONTEXT_WINDOW;
}

export function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (typeof value === 'string') return [value];
  return [];
}

/**
 * Normalizes a model's published input/output format metadata into lowercase
 * tokens. A catalog entry may publish the format as a string ("json"), an
 * array (["json", "text"]), or a comma/plus/whitespace-separated string
 * ("json,text"). Returns an empty list when the entry publishes nothing.
 */
export function formatTokens(format: unknown): string[] {
  if (Array.isArray(format)) return format
    .filter((v): v is string => typeof v === 'string')
    .flatMap((v) => v.toLowerCase().split(/[,+\s]+/))
    .filter(Boolean);
  if (typeof format === 'string') return format.toLowerCase().split(/[,+\s]+/).filter(Boolean);
  return [];
}

/**
 * Returns the first non-empty string from a list of candidate values, else
 * undefined. Used to extract the model's chain-of-thought / reasoning field,
 * which reasoning-capable models (o1, o3-mini, OpenRouter reasoning models)
 * return under a variety of keys alongside the final content.
 */
export function firstNonEmptyString(candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate;
  }
  return undefined;
}

/**
 * Reads a capability flag from either the flat OpenAI-style field
 * (`supports_vision`) or the nested Mistral-style `capabilities` object
 * (`capabilities.vision`), since gateways disagree on where they put it.
 */
export function readCapabilityFlag(model: Record<string, unknown>, key: string): boolean {
  if (model[key] === true || model[key] === 'true') return true;
  const caps = model.capabilities;
  if (caps && typeof caps === 'object') {
    const value = (caps as Record<string, unknown>)[key];
    if (value === true || value === 'true') return true;
  }
  return false;
}

/**
 * Decides whether a catalogue entry can serve a text chat completion, using
 * only metadata the provider publishes at runtime.
 *
 * Returns null when the gateway gives no signal at all, meaning
 * "assume chat-capable" -- the historical behaviour for catalogs (mostly
 * local ones) that omit capability flags entirely.
 *
 * The signals, in order:
 *   1. Mistral's explicit `capabilities.completion_chat` boolean.
 *   2. OpenRouter-style `output_modalities`: a model whose published output
 *      modalities include no text cannot answer a chat completion.
 *   3. xAI's sparse listing, where image-generation models carry
 *      `image_price` and no text token prices while chat models carry text
 *      token prices.
 *
 * Nothing here is inferred from the model id. Media models are distinguished
 * by the modalities and pricing fields their own gateway reports, so a newly
 * added image or OCR model is handled correctly with no stage7-side change.
 */
export function canServeChat(model: Record<string, unknown>): boolean | null {
  const caps = model.capabilities;
  if (caps && typeof caps === 'object') {
    const completionChat = (caps as Record<string, unknown>).completion_chat;
    if (typeof completionChat === 'boolean') return completionChat;
  }

  const architecture = (model.architecture || {}) as Record<string, unknown>;
  const outputModalities = asStringArray(architecture.output_modalities ?? model.output_modalities);

  // A model whose published output modalities include no text cannot answer a
  // chat completion (image/audio/video-only generators).
  if (outputModalities.length > 0) {
    return outputModalities.includes('text');
  }

  const modality = String(architecture.modality ?? model.modality ?? '');
  const outputModality = modality.split('->').at(-1)?.toLowerCase();
  if (outputModality && /(?:^|[+,\s])text(?:$|[+,\s])/.test(outputModality) === false) {
    return false;
  }

  // xAI lists image-generation models alongside chat models on the same
  // /models endpoint. The image models carry image_price and no text token
  // prices; chat models carry text token prices. This is the only reliable
  // discriminator in xAI's sparse listing.
  const hasTextPrice = model.prompt_text_token_price != null || model.completion_text_token_price != null;
  const hasMediaPrice = ['image_price', 'video_price', 'audio_price'].some((key) => model[key] != null);
  if (hasMediaPrice || hasTextPrice) {
    // Media generation prices without text-token prices indicate a non-chat
    // model, regardless of which generated modality the provider exposes.
    if (hasMediaPrice && !hasTextPrice) return false;
    return true;
  }

  // Some catalogs expose generation models by id but omit modality and pricing
  // metadata. Keep this fallback narrow: general video-input models can still
  // serve chat, while explicitly named media generators cannot.
  if (/(?:^|[/_-])imagine-(?:image|video)(?:$|[_.-])|(?:^|[/_-])(?:image|video)-(?:generation|gen)(?:$|[_.-])/i.test(String(model.id ?? ''))) {
    return false;
  }

  // No modality or pricing metadata: assume chat-capable.
  return null;
}

export function shouldOmitModel(model: Record<string, unknown>): boolean {
  const caps = model.capabilities;
  const completionChat = caps && typeof caps === 'object'
    ? (caps as Record<string, unknown>).completion_chat
    : undefined;
  if (completionChat === false) return true;

  const hasTextPrice = model.prompt_text_token_price != null || model.completion_text_token_price != null;
  const hasMediaPrice = ['image_price', 'video_price', 'audio_price'].some((key) => model[key] != null);
  return hasMediaPrice && !hasTextPrice;
}

export function readCapabilities(model: Record<string, unknown>, id: string): string[] {
  const architecture = (model.architecture || {}) as Record<string, unknown>;
  const modality = architecture.modality;
  const inputModalities = asStringArray(architecture.input_modalities ?? model.input_modalities);
  const outputModalities = asStringArray(architecture.output_modalities ?? model.output_modalities);

  const caps: string[] = [];
  const chat = canServeChat(model);
  if (chat !== false) caps.push('chat');
  if (
    readCapabilityFlag(model, 'vision')
    ||
    readCapabilityFlag(model, 'supports_vision')
    || modality === 'vision+text'
    || id.includes('vision')
    || inputModalities.includes('image')
    || inputModalities.includes('video')
  ) caps.push('vision');
  if (inputModalities.includes('audio') || readCapabilityFlag(model, 'supports_audio')) caps.push('audio');
  if (id.includes('code') || id.includes('coder')) caps.push('code');
  if (
    readCapabilityFlag(model, 'supports_reasoning')
    || id.includes('reason') || id.includes('r1') || id.includes('think')
    || id.includes('o1') || id.includes('o3')
  ) caps.push('reasoning');
  if (readCapabilityFlag(model, 'supports_image_generation') || id.includes('creative') || id.includes('image') || id.includes('dall') || id.includes('flux') || id.includes('stable') || id.includes('midjourney')) {
    // pure image generation model
  } else if (id.includes('creative')) {
    caps.push('creative');
  }
  for (const media of ['image', 'audio', 'video']) {
    if (
      outputModalities.includes(media)
      || readCapabilityFlag(model, `supports_${media}_generation`)
    ) caps.push(`${media}_generation`);
  }
  return caps;
}
