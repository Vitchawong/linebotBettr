require('dotenv').config();
const express = require('express');
const line = require('@line/bot-sdk');
const Anthropic = require('@anthropic-ai/sdk');
const { buildSystemBlocks, splitIntoBubbles } = require('./prompts');

// ---- Config ----
const lineConfig = {
  channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN,
  channelSecret: process.env.LINE_CHANNEL_SECRET,
};

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

// Two-tier model routing: most messages go to the small/fast model; we
// escalate to the large model when the message is an image, is long, has
// built up a long conversation, or touches a topic BASE_PROMPT treats as
// safety-critical (medical boundary, extreme dieting, disordered-eating
// signals, emotional distress). Getting nuance wrong on those topics costs
// far more than the latency saved by using the small model, so we don't
// try to save tokens there.
const MODEL_SMALL = 'claude-haiku-4-5-20251001';
const MODEL_LARGE = 'claude-sonnet-4-6';

const ESCALATION_KEYWORDS = [
  // medical / conditions
  'เบาหวาน', 'ไต', 'หัวใจ', 'ตั้งครรภ์', 'ยา', 'โรค', 'ป่วย', 'อาการ',
  // extreme dieting / disordered-eating signals
  'อดอาหาร', 'ไม่กิน', 'ล้วงคอ', 'อาเจียน', 'รู้สึกผิด', 'อ้วนไป', 'ผอมไป',
  'หักโหม', 'ลดน้ำหนักเร็ว',
  // emotional distress
  'เศร้า', 'ทำร้ายตัวเอง', 'ท้อ', 'หมดหวัง', 'เครียดมาก',
];

const LONG_MESSAGE_CHAR_THRESHOLD = 220;
const LONG_HISTORY_MESSAGE_THRESHOLD = 12;

// `content` here is whatever gets passed into getClaudeReply: a plain
// string, or an array of content blocks (image + optional text).
function needsLargeModel(content, historyLength) {
  const blocks = Array.isArray(content) ? content : null;
  const hasImage = blocks ? blocks.some((b) => b.type === 'image') : false;
  if (hasImage) return true;

  if (historyLength > LONG_HISTORY_MESSAGE_THRESHOLD) return true;

  const text = blocks
    ? blocks
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join(' ')
    : content;

  if (!text) return false;
  if (text.length > LONG_MESSAGE_CHAR_THRESHOLD) return true;
  if (ESCALATION_KEYWORDS.some((kw) => text.includes(kw))) return true;

  return false;
}

// LINE's replyMessage/pushMessage accept at most 5 message objects per call.
const MAX_LINE_MESSAGES = 5;

// 400 (the original spec) was tight enough that replies mixing Thai +
// English loanwords (e.g. "เลเยอร์", "six pack") could get squeezed right
// at the token budget edge, which is part of what caused the garbled-text
// bug fixed earlier. 550 is a middle ground: faster than the 700 we set
// as that bug's fix, while still leaving headroom for the normal 1-3
// bubble, up-to-5-sentence format. Drop to 400 if you want the extra
// speed and are OK re-monitoring for truncation artifacts.
const MAX_TOKENS = 400;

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

// Matches natural Thai phrases anywhere in the message, e.g. "คุยกับเบนหน่อย",
// "อยากคุยกับเบลล์ค่ะ", "เปลี่ยนเป็นเบน". Intentionally not anchored/exact like
// PERSONA_COMMAND_RE above, since users won't type an exact command syntax.
// "เบน" as a substring can't accidentally match inside "เบลล์" (the character
// right after เบ differs: น vs ล), so the two patterns can't both match.
const TALK_TO_BEN_RE = /(คุยกับเบน|เปลี่ยนเป็นเบน)/;
const TALK_TO_BELLE_RE = /(คุยกับเบลล์|เปลี่ยนเป็นเบลล์)/;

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
// blocks (e.g. an image block plus a text block, when the user sent both
// together and they got batched by the debounce buffer below).
// Returns the sanitized reply text from Claude, which may contain "|||"
// delimiters marking where it should be split into separate LINE bubbles
// (see BASE_PROMPT's formatting rules in prompts.js). History is stored
// with the delimiters intact so a future summarization step can read it as
// a single reply.
async function getClaudeReply(userId, content) {
  pushToHistory(userId, 'user', content);

  const history = getHistory(userId);

  const system = buildSystemBlocks({
    persona: getPersona(userId),
    userMemory: '', // wire up to your summarization step later
    programState: 'none',
    includeProgram: false,
  });

  const model = needsLargeModel(content, history.length) ? MODEL_LARGE : MODEL_SMALL;

  const response = await anthropic.messages.create({
    model,
    max_tokens: MAX_TOKENS,
    system,
    messages: history,
  });

  const rawReply = response.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim();

  console.log(`[${userId}] model=${model} cache_read=${response.usage?.cache_read_input_tokens ?? 0} cache_write=${response.usage?.cache_creation_input_tokens ?? 0}`);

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

// ---- Per-user debounce buffer ----
// LINE always delivers an image + a text message sent "together" as two
// separate webhook events. Without batching, each event independently
// triggers its own Claude call and its own reply, which is why the bot
// answered twice. Instead, we buffer content blocks per user for a short
// window and, once things go quiet, combine everything into a single
// Claude call and a single set of LINE bubbles sent via pushMessage.
// (We use pushMessage here instead of replyMessage because after a
// debounce delay the original replyToken(s) may already be stale/expired,
// and because we're deliberately not replying 1:1 to a specific event.)
const DEBOUNCE_MS = 3500;
const pendingBuffers = new Map(); // userId -> { blocks: string|block[], timer }

function bufferAndSchedule(userId, contentBlock) {
  let buf = pendingBuffers.get(userId);
  if (!buf) {
    buf = { blocks: [], timer: null };
    pendingBuffers.set(userId, buf);
  }
  buf.blocks.push(contentBlock);

  if (buf.timer) clearTimeout(buf.timer);
  buf.timer = setTimeout(() => {
    flushBuffer(userId).catch((err) => {
      console.error(`Failed to flush buffer for ${userId}:`, err);
    });
  }, DEBOUNCE_MS);
}

async function flushBuffer(userId) {
  const buf = pendingBuffers.get(userId);
  if (!buf || buf.blocks.length === 0) return;
  pendingBuffers.delete(userId);

  // Single plain-text message: keep it as a string (matches original
  // behavior / keeps history simple). Anything else (image blocks, or a
  // mix of image + text) becomes a content-block array.
  const content =
    buf.blocks.length === 1 && typeof buf.blocks[0] === 'string'
      ? buf.blocks[0]
      : buf.blocks.flatMap((b) => (typeof b === 'string' ? [{ type: 'text', text: b }] : b));

  let replyText;
  try {
    replyText = await getClaudeReply(userId, content);
    console.log(`Reply to ${userId}: ${replyText}`);
  } catch (err) {
    console.error('Claude API error:', err);
    replyText = 'Sorry, something went wrong on my end. Please try again in a moment.';
  }

  try {
    await client.pushMessage(userId, toLineMessages(replyText));
  } catch (err) {
    console.error('LINE push error:', err);
  }
}

// ---- LINE event handling ----
// Deliberately synchronous/fast: this only validates the event, handles
// the persona-switch command inline (single immediate reply, no Claude
// call needed), or hands normal text/image content off to the debounce
// buffer. It never awaits a Claude call directly, so the webhook route
// below can ack LINE quickly and avoid triggering redelivery.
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
    const wantsBen = TALK_TO_BEN_RE.test(text);
    const wantsBelle = TALK_TO_BELLE_RE.test(text);

    if (personaMatch || wantsBen || wantsBelle) {
      const persona = personaMatch ? personaMatch[1].toLowerCase() : wantsBelle ? 'belle' : 'ben';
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

    bufferAndSchedule(userId, text);
    return null;
  }

  if (event.message.type === 'image') {
    console.log(`Image message from ${userId}: ${event.message.id}`);
    try {
      const imageBlock = await getImageContentBlock(event.message.id);
      bufferAndSchedule(userId, [imageBlock]);
    } catch (err) {
      console.error('Failed to fetch image from LINE:', err);
      return client.replyMessage(event.replyToken, {
        type: 'text',
        text: "Sorry, I couldn't load that image. Please try sending it again.",
      });
    }
    return null;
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
// IMPORTANT: we ack LINE with 200 as soon as events are validated/queued,
// NOT after Claude has replied. Actual Claude calls happen later, off the
// request/response cycle, via the debounce buffer + pushMessage. This is
// what stops LINE from redelivering the webhook (which was the root cause
// of duplicate replies on quick successive messages).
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