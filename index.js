require('dotenv').config();
const express = require('express');
const line = require('@line/bot-sdk');
const Anthropic = require('@anthropic-ai/sdk');
const { buildSystemPrompt, splitIntoBubbles } = require('./prompts');

// ---- Config ----
const lineConfig = {
  channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN,
  channelSecret: process.env.LINE_CHANNEL_SECRET,
};

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

// const MODEL = 'claude-haiku-4-5-20251001';
const MODEL = 'claude-sonnet-4-6';

// LINE's replyMessage/pushMessage accept at most 5 message objects per call.
const MAX_LINE_MESSAGES = 5;

// Bumped from 400 -> 700. 400 was tight enough that replies (especially
// ones mixing Thai + English loanwords like "เลเยอร์", "six pack") could
// get squeezed right at the token budget edge, which raised the odds of
// malformed/garbled output. 700 gives headroom for the normal 1-3 bubble,
// up-to-5-sentence format without meaningfully changing response time.
const MAX_TOKENS = 700;

// Simple in-memory conversation history per user. This resets whenever
// Render restarts the service (e.g. on redeploy, or after idling on the
// free tier). Fine for getting started; swap for a database later if you
// want history to survive restarts.
const conversations = new Map();
const MAX_HISTORY_MESSAGES = 20;

// Which persona each user has chosen. Defaults to 'ben' until they say
// otherwise. Same in-memory caveat as conversations above.
const userPersonas = new Map();
const DEFAULT_PERSONA = 'ben';

function getPersona(userId) {
  return userPersonas.get(userId) || DEFAULT_PERSONA;
}

function setPersona(userId, persona) {
  userPersonas.set(userId, persona);
}

// Matches messages like "persona: belle", "Persona:Ben", "PERSONA : Belle"
const PERSONA_COMMAND_RE = /^\s*persona\s*:\s*(ben|belle)\s*$/i;

function getHistory(userId) {
  if (!conversations.has(userId)) conversations.set(userId, []);
  return conversations.get(userId);
}

function pushToHistory(userId, role, content) {
  const history = getHistory(userId);
  history.push({ role, content });
  if (history.length > MAX_HISTORY_MESSAGES) {
    history.splice(0, history.length - MAX_HISTORY_MESSAGES);
  }
}

// ---- Output sanitation ----
// Strips glyphs from scripts we never expect in a Thai/English bot reply
// (Lao, Myanmar, Khmer, and a few other ranges that sit near Thai in
// Unicode). This is a safety net: if a reply ever comes back with stray
// characters from these ranges, we scrub them before the text is (a) shown
// to the user and (b) saved into conversation history. (b) matters most —
// without it, one garbled reply gets stored, the model sees its own past
// output on the next turn, and can echo/continue the corruption for that
// user going forward.
const UNEXPECTED_SCRIPT_RE = /[\u0E80-\u0EFF\u1000-\u109F\u1780-\u17FF\u1980-\u19DF]/g;

function sanitizeReply(text) {
  return text.replace(UNEXPECTED_SCRIPT_RE, '').replace(/[ \t]{2,}/g, ' ').trim();
}

// ---- LINE media helpers ----
async function streamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Downloads an image the user sent on LINE and turns it into an
// Anthropic API image content block (base64-encoded).
async function getImageContentBlock(messageId) {
  const stream = await client.getMessageContent(messageId);
  const buffer = await streamToBuffer(stream);
  return {
    type: 'image',
    source: {
      type: 'base64',
      media_type: 'image/jpeg', // LINE always delivers image messages as JPEG
      data: buffer.toString('base64'),
    },
  };
}

// ---- Claude call ----
// `content` can be a plain string (text message) or an array of content
// blocks (e.g. a pending image block plus this new text block, combined
// via takePendingImages() below when the user follows up on a photo).
// Returns the sanitized reply text from Claude, which may contain "|||"
// delimiters marking where it should be split into separate LINE bubbles
// (see BASE_PROMPT's formatting rules in prompts.js). History is stored
// with the delimiters intact so a future summarization step can read it as
// a single reply.
async function getClaudeReply(userId, content) {
  pushToHistory(userId, 'user', content);

  const system = buildSystemPrompt({
    persona: getPersona(userId),
    userMemory: '', // wire up to your summarization step later
    programState: 'none',
    includeProgram: false,
  });

  const response = await anthropic.messages.create({
    model: MODEL,
    max_tokens: MAX_TOKENS,
    system,
    messages: getHistory(userId),
  });

  const rawReply = response.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim();

  const reply = sanitizeReply(rawReply);

  pushToHistory(userId, 'assistant', reply);
  return reply;
}

// Turns a raw Claude reply (possibly "|||"-delimited) into an array of
// LINE text message objects, ready to pass to replyMessage/pushMessage.
// Caps at MAX_LINE_MESSAGES since that's the hard limit LINE enforces per
// call; if the model ever over-produces bubbles, the last bubble absorbs
// the remainder so nothing silently gets dropped.
function toLineMessages(rawText) {
  const bubbles = splitIntoBubbles(rawText);

  if (bubbles.length === 0) {
    return [{ type: 'text', text: rawText.trim() || '...' }];
  }

  if (bubbles.length > MAX_LINE_MESSAGES) {
    const head = bubbles.slice(0, MAX_LINE_MESSAGES - 1);
    const tail = bubbles.slice(MAX_LINE_MESSAGES - 1).join(' ');
    return [...head, tail].map((text) => ({ type: 'text', text }));
  }

  return bubbles.map((text) => ({ type: 'text', text }));
}

// ---- Per-user pending image ("ask, then wait for the follow-up text") ----
// LINE always delivers an image + a text message sent "together" as two
// separate webhook events, so handling each independently caused the bot
// to answer twice. Instead of guessing a debounce window, we ask the user
// what they want to know about the image and hold it until their next text
// message arrives, then combine the two into a single Claude call.
//
// blocks: array of Anthropic image content blocks (supports the user
//         sending more than one photo before following up with text)
// timestamp: last-updated time, used to expire stale pending images so a
//            much-later unrelated message doesn't accidentally get an old
//            photo attached to it
const PENDING_IMAGE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const pendingImages = new Map(); // userId -> { blocks: [], timestamp: number }

function askAboutImageText(persona) {
  return persona === 'belle'
    ? 'ต้องการทราบอะไรเกี่ยวกับรูปนี้คะ'
    : 'ต้องการทราบอะไรเกี่ยวกับรูปนี้ครับ';
}

function addPendingImage(userId, imageBlock) {
  const existing = pendingImages.get(userId);
  const isFresh = existing && Date.now() - existing.timestamp <= PENDING_IMAGE_TTL_MS;
  const blocks = isFresh ? existing.blocks : [];
  blocks.push(imageBlock);
  pendingImages.set(userId, { blocks, timestamp: Date.now() });
}

// Pops the user's pending image blocks if any exist and haven't expired.
// Returns [] if there's nothing usable, and always clears the entry so a
// stale/expired image never silently gets attached to a later message.
function takePendingImages(userId) {
  const existing = pendingImages.get(userId);
  pendingImages.delete(userId);
  if (!existing) return [];
  if (Date.now() - existing.timestamp > PENDING_IMAGE_TTL_MS) return [];
  return existing.blocks;
}

// Periodic sweep so pending images that never get a follow-up don't sit in
// memory forever.
setInterval(() => {
  const now = Date.now();
  for (const [userId, entry] of pendingImages) {
    if (now - entry.timestamp > PENDING_IMAGE_TTL_MS) {
      pendingImages.delete(userId);
    }
  }
}, 5 * 60 * 1000).unref();

// ---- LINE event handling ----
// Text messages are answered immediately (directly, or combined with a
// pending image via takePendingImages). Image messages are held via
// addPendingImage and immediately get a short clarifying-question reply
// instead of a Claude call — the actual Claude call happens once the
// follow-up text arrives.
async function handleEvent(event) {
  if (event.type !== 'message') {
    return null;
  }

  // LINE marks retried webhook deliveries with deliveryContext.isRedelivery.
  // Skip these outright — without this check, any webhook that isn't
  // acked fast enough gets resent and reprocessed from scratch, which is
  // what caused the "types multiple messages -> bot replies twice" bug.
  if (event.deliveryContext?.isRedelivery) {
    console.log('Skipping redelivered webhook event:', event.webhookEventId);
    return null;
  }

  const userId = event.source.userId || 'unknown-user';

  if (event.message.type === 'text') {
    const text = event.message.text;
    console.log(`Message from ${userId}: ${text}`);

    const personaMatch = text.match(PERSONA_COMMAND_RE);
    if (personaMatch) {
      const persona = personaMatch[1].toLowerCase();
      setPersona(userId, persona);
      const confirmText =
        persona === 'belle'
          ? 'เปลี่ยนเป็นเบลล์แล้วนะ 🙂 คุยกันต่อได้เลย'
          : 'เปลี่ยนเป็นเบนแล้วนะ คุยกันต่อได้เลย';
      return client.replyMessage(event.replyToken, {
        type: 'text',
        text: confirmText,
      });
    }

    // If the user has a photo pending (sent earlier, still within TTL),
    // this text is their answer to "ต้องการทราบอะไรเกี่ยวกับรูปนี้" — combine
    // the image(s) with this text into a single Claude call. Otherwise
    // it's just a normal standalone text message.
    const pendingBlocks = takePendingImages(userId);
    const content = pendingBlocks.length > 0 ? [...pendingBlocks, { type: 'text', text }] : text;

    let replyText;
    try {
      replyText = await getClaudeReply(userId, content);
      console.log(`Reply to ${userId}: ${replyText}`);
    } catch (err) {
      console.error('Claude API error:', err);
      replyText = 'Sorry, something went wrong on my end. Please try again in a moment.';
    }

    return client.replyMessage(event.replyToken, toLineMessages(replyText));
  }

  if (event.message.type === 'image') {
    console.log(`Image message from ${userId}: ${event.message.id}`);
    try {
      const imageBlock = await getImageContentBlock(event.message.id);
      addPendingImage(userId, imageBlock);
    } catch (err) {
      console.error('Failed to fetch image from LINE:', err);
      return client.replyMessage(event.replyToken, {
        type: 'text',
        text: "Sorry, I couldn't load that image. Please try sending it again.",
      });
    }

    // Don't call Claude yet — ask what they want to know and wait for the
    // follow-up text (handled above), which is what actually triggers the
    // combined image+text Claude call.
    return client.replyMessage(event.replyToken, {
      type: 'text',
      text: askAboutImageText(getPersona(userId)),
    });
  }

  // Unsupported message type (video, audio, sticker, location, etc.)
  return null;
}

// ---- Express app ----
const app = express();
const client = new line.Client(lineConfig);

// The LINE middleware validates the signature and needs the RAW body,
// so this route must NOT have express.json() applied before it.
//
// IMPORTANT: we ack LINE with 200 immediately, then process events async
// in the background. This keeps the webhook response fast regardless of
// how long the Claude call inside handleEvent() takes, which is what
// stops LINE from redelivering the webhook (the root cause of duplicate
// replies on quick successive messages).
app.post('/webhook', line.middleware(lineConfig), (req, res) => {
  console.log(`Incoming webhook: ${req.body.events?.length || 0} event(s)`);
  res.status(200).end();

  Promise.all(req.body.events.map(handleEvent)).catch((err) => {
    console.error('Webhook handler error:', err);
  });
});

app.get('/', (req, res) => {
  res.send('LINE Claude bot is running.');
});

const port = process.env.PORT || 3000;
app.listen(port, () => {
  console.log(`Server listening on port ${port}`);
  console.log(`Webhook endpoint: /webhook`);
});