// turns images in a message into text captions, so every model can understand them, even those without image input.
// the caption is added to the message's content, so it's saved with the message and never needs captioning again.
// models with vision are given recent images themselves instead, with the saved captions standing in for older ones
import { Message } from 'discord.js';

import { openRouter } from '..';
import { responseText } from './models';

const CAPTION_MODEL = 'deepseek/deepseek-v4.1-flash-1017';
const MAX_IMAGES = 4; // per message. any more are ignored
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5MB, about the most any provider allows
const SUPPORTED_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

// a "(url) [image: caption]" line, or "(url) [image]" for one not captioned yet. the caption can span lines, so it ends at a "]" that ends a line
const IMAGE_LINE_RE = /^\((https?:\/\/\S+?)\) \[image(?:: ([\s\S]*?))?\]$/gm;

const captionPrompt = `Describe this image in 1-3 sentences, for someone who can't see it.
Transcribe any text in it verbatim. Only include the description, no preamble.`;

const CAPTION_TIMEOUT = 30_000; // 30 seconds

// a reason an image can't be captioned, worded to show to the model as-is
class UnviewableImageError extends Error {}

// the response body, stopping as soon as it's too big, so a huge file is never downloaded in full
async function readImage(response: Response, maxBytes = MAX_IMAGE_BYTES): Promise<Buffer> {
  if (Number(response.headers.get('content-length')) > maxBytes) throw new UnviewableImageError('too large to view');

  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body ?? []) { // throwing mid-loop cancels the rest of the download
    length += chunk.length;
    if (length > maxBytes) throw new UnviewableImageError('too large to view');
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}

/**
 * Every image in a message: attachments, plus images in embeds (e.g. a link preview, or a gif from tenor).
 * fetch is where it's downloaded from, and shown is the url the model sees, which it can give to view_image
 */
function getImages(message: Message): { fetch: string, shown: string, size?: number }[] {
  // signed urls, which expire after about a day. by then the message has usually left the conversation anyway
  const attachments = message.attachments
    .filter((attachment) => attachment.contentType?.startsWith('image'))
    .map((attachment) => ({ fetch: attachment.url, shown: attachment.url, size: attachment.size }));
  // downloaded through discord's proxied copy, so we never fetch from whatever site the link was to. the original url is shorter to show though
  const embeds = message.embeds
    .map((embed) => embed.image ?? embed.thumbnail)
    .filter((image) => !!image?.url)
    .map((image) => ({ fetch: image!.proxyURL ?? image!.url, shown: image!.url }));

  return [...attachments, ...embeds].slice(0, MAX_IMAGES);
}

/**
 * The image at a url, as a base64 data url, which is how the model is given it.
 * Throws UnviewableImageError if it's an image that can't be viewed
 */
async function fetchImage(url: string): Promise<string> {
  // some sites (e.g. wikimedia) refuse requests without a user agent
  const response = await fetch(url, { headers: { 'User-Agent': 'FooBar Discord bot' }, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Image fetch responded with status ${response.status}`);

  const mediaType = response.headers.get('content-type')?.split(';')[0] ?? '';
  if (!SUPPORTED_TYPES.includes(mediaType)) throw new UnviewableImageError(`unsupported format (${mediaType || 'unknown'}), couldn't be viewed`);

  const data = await readImage(response);
  return `data:${mediaType};base64,${data.toString('base64')}`;
}

/**
 * A short description of the image at a url. If a question is given, the description answers it too.
 * Throws UnviewableImageError if it's an image that can't be viewed
 */
async function captionImage(url: string, question?: string): Promise<string> {
  const imageUrl = await fetchImage(url);

  const result = await openRouter.beta.responses.send({
    responsesRequest: {
      model: CAPTION_MODEL,
      maxOutputTokens: 1024, // room for any reasoning before the caption itself
      input: [{
        role: 'user',
        content: [
          { type: 'input_image', detail: 'auto', imageUrl },
          { type: 'input_text', text: question ? `${captionPrompt}\nAlso answer this about the image: ${question}` : captionPrompt },
        ],
      }],
    },
  }, { timeoutMs: CAPTION_TIMEOUT, retries: { strategy: 'none' } }); // the reply waits on this, so give up rather than keep the user waiting

  const caption = responseText(result);
  if (!caption) throw new Error('The caption model returned no text');
  return caption;
}

/**
 * The message's text, with a "(url) [image: ...]" line for each image in it.
 * A failed caption is noted rather than thrown, so it never stops a reply
 */
async function withCaptions(message: Message): Promise<string> {
  const captions = await Promise.all(getImages(message).map(async (image) => {
    // discord says how big attachments are, so those can be skipped without downloading anything
    if (image.size && image.size > MAX_IMAGE_BYTES) return `(${image.shown}) [image: too large to view]`;

    const caption = await captionImage(image.fetch).catch((error) => {
      if (error instanceof UnviewableImageError) return error.message;
      console.error('Failed to caption image:', error);
      return 'couldn\'t be viewed';
    });

    return `(${image.shown}) [image: ${caption}]`;
  }));

  return [message.content, ...captions].filter(Boolean).join('\n');
}

// the message's text, with a "(url) [image]" line for each image in it, for a model that's given the images themselves while the captions are made
function withImagePlaceholders(message: Message): string {
  const lines = getImages(message).map((image) => `(${image.shown}) [image${image.size && image.size > MAX_IMAGE_BYTES ? ': too large to view' : ''}]`);
  return [message.content, ...lines].filter(Boolean).join('\n');
}

/**
 * The images in a saved message's "(url) [image...]" lines, for a model with vision, and the text to go with them,
 * where each line says it's shown instead of giving its caption. One that can't be fetched keeps its caption, or says why if it has none
 */
async function withImages(content: string): Promise<{ text: string, images: string[] }> {
  const lines = [...content.matchAll(IMAGE_LINE_RE)];
  if (lines.length === 0) return { text: content, images: [] };

  const fetched = await Promise.all(lines.map(([, url]) => fetchImage(url).catch((error) => {
    if (!(error instanceof UnviewableImageError)) console.error('Failed to fetch image:', error);
    return { failure: error instanceof UnviewableImageError ? error.message : 'couldn\'t be viewed' };
  })));

  const images: string[] = [];
  let i = 0;
  const text = content.replace(IMAGE_LINE_RE, (line, url, caption) => {
    const image = fetched[i++];
    if (typeof image !== 'string') return caption ? line : `(${url}) [image: ${image.failure}]`;
    images.push(image);
    return `(${url}) [image ${images.length}, shown below]`; // numbered, so a message with several can be told apart
  });

  return { text, images };
}

/**
 * The image at a url as it is, up to maxBytes, for set_avatar, which checks what it is with imageType.
 * Throws if it can't be downloaded, or is too big
 */
async function fetchImageBytes(url: string, maxBytes: number): Promise<Buffer> {
  const response = await fetch(url, { headers: { 'User-Agent': 'FooBar Discord bot' }, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Image fetch responded with status ${response.status}`);
  try {
    return await readImage(response, maxBytes);
  } catch (error) {
    throw error instanceof UnviewableImageError ? new Error(`it's over ${maxBytes / (1024 * 1024)}MB`) : error;
  }
}

// an image's type by what it starts with, since a url's content type or a file's name can be wrong. undefined if it isn't one of SUPPORTED_TYPES
function imageType(data: Buffer): string | undefined {
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (data.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return undefined;
}

export { captionImage, fetchImage, fetchImageBytes, imageType, withCaptions, withImagePlaceholders, withImages };
