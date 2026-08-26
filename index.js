require('dotenv').config();
const express = require('express');
const line = require('@line/bot-sdk');
const Anthropic = require('@anthropic-ai/sdk');
const { buildSystemBlocks, splitIntoBubbles, SUMMARIZATION_PROMPT } = require('./prompts');
const db = require('./db');

// ---- Config ----
const lineConfig = {
  channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN,
  channelSecret: process.env.LINE_CHANNEL_SECRET,
};

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

// Model routing is now a flat tier switch: free tier ALWAYS uses the
// small/fast model, paid tier ALWAYS uses the large model — no
// exceptions for images or safety-sensitive keywords. This intentionally
// removes the previous escalation safety net (free users used to jump to
// the large model for medical/disordered-eating/distress signals or
// images); confirmed as a deliberate choice, not an oversight. If this
// ever needs to come back, `needsLargeModel`-style keyword/image checks
// would need to be reintroduced here.
// Model routing:
// - free tier: ALWAYS the small/fast model, no exceptions — confirmed
//   deliberate decision, even for images or safety-sensitive content.
// - paid tier: defaults to the small model too (cost control), but
//   escalates to the large model for complex or heavy-emotion messages
//   (per PRD system-prompt cost-control note: "ข้อความทั่วไปใช้ Claude
//   รุ่นเล็ก — escalate ขึ้นรุ่นใหญ่เฉพาะเมื่อซับซ้อน/อารมณ์หนัก").
//   Free tier does NOT get this escalation — that's a separate,
//   explicitly confirmed decision from earlier in this project.
const MODEL_SMALL = 'claude-haiku-4-5-20251001';
const MODEL_LARGE = 'claude-sonnet-4-6';

// Signals treated as "complex/อารมณ์หนัก" for paid-tier escalation:
// medical conditions, extreme dieting/disordered-eating signals, and
// emotional distress. This is a plain keyword match, not true complexity
// detection — genuinely "complex" (e.g. multi-part reasoning) isn't
// reliably catchable by regex, so this only covers the emotional-weight
// half of the PRD's "ซับซ้อน/อารมณ์หนัก" criterion, not full complexity.
const ESCALATION_KEYWORDS = [
  // medical / conditions
  'เบาหวาน', 'ไต', 'หัวใจ', 'ตั้งครรภ์', 'ยา', 'โรค', 'ป่วย', 'อาการ',
  // extreme dieting / disordered-eating signals
  'อดอาหาร', 'ไม่กิน', 'ล้วงคอ', 'อาเจียน', 'รู้สึกผิด', 'อ้วนไป', 'ผอมไป',
  'หักโหม', 'ลดน้ำหนักเร็ว',
  // emotional distress
  'เศร้า', 'ทำร้ายตัวเอง', 'ท้อ', 'หมดหวัง', 'เครียดมาก',
];

function contentToPlainText(content) {
  const blocks = Array.isArray(content) ? content : null;
  return blocks
    ? blocks
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join(' ')
    : content || '';
}

function selectModel(content, tier) {
  if (tier !== 'paid') return MODEL_SMALL; // free tier: flat, no escalation

  const text = contentToPlainText(content);
  if (text && ESCALATION_KEYWORDS.some((kw) => text.includes(kw))) return MODEL_LARGE;
  return MODEL_SMALL;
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

// Persona, tier, and full chat history are persisted in Postgres (see
// db.js) instead of in-memory Maps, so they survive Render restarts and
// free-tier spin-downs.
//
// How much history gets sent to Claude per turn depends on tier:
// - free tier: last 3 messages only — minimal context, keeps free-tier
//   calls cheap and fast on top of already using the small model
// - paid tier: last 20 messages — fuller conversational context
const FREE_TIER_HISTORY_LIMIT = 3;
const PAID_TIER_HISTORY_LIMIT = 20;

function historyLimitForTier(tier) {
  return tier === 'paid' ? PAID_TIER_HISTORY_LIMIT : FREE_TIER_HISTORY_LIMIT;
}

// Free tier only gets to SEE the first 3 bullet lines of their memory
// summary, per PRD 2.2 ("free tier: keeps ~3 latest items"). Nothing is
// deleted from users.memory in the database — this is a read-time view
// truncation only, so if a user upgrades to paid, their full memory
// summary is immediately visible again with no data loss.
//
// Caveat: memory bullets aren't individually timestamped (summarizeMemory
// regenerates the whole summary each cycle), so "first 3 lines" means
// "whatever the model wrote first" — usually basic info/goals, per
// SUMMARIZATION_PROMPT's category order — not strictly "3 most recently
// mentioned facts." It reliably makes free tier's memory shallower than
// paid's, which is the actual point of the tier gate.
const FREE_TIER_MEMORY_ITEMS = 3;

function memoryForTier(memory, tier) {
  if (tier === 'paid' || !memory) return memory;

  return memory
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .slice(0, FREE_TIER_MEMORY_ITEMS)
    .join('\n');
}

// ---- Memory summarization (PRD 2.2) ----
// Per the PRD: update the memory summary every 10-15 messages, not every
// message, to control processing cost. 12 sits in the middle of that
// range.
const SUMMARY_INTERVAL = 12;

// Turns one stored message's content (a plain string, or a content-block
// array containing text/image blocks) into a flat line of text for the
// summarization transcript. Images have no text to summarize on their
// own, so they're represented by a placeholder — enough for the
// summarizer to know an image was shared without needing to re-look at it.
function contentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (block.type === 'text') return block.text;
      if (block.type === 'image') return '[ผู้ใช้ส่งรูปภาพ]';
      return '';
    })
    .filter(Boolean)
    .join(' ');
}

// Runs SUMMARIZATION_PROMPT over the last SUMMARY_INTERVAL messages plus
// the existing memory, and saves the result back to the user's row.
// Deliberately fire-and-forget from the caller's perspective (see call
// site in getClaudeReply) — a failed or slow summarization should never
// delay or break the user's actual reply. Uses the small/cheap model
// since this is a background bookkeeping task, not a user-facing reply.
async function summarizeMemory(userId) {
  try {
    const [currentMemory, recentHistory] = await Promise.all([
      db.getMemory(userId),
      db.getHistory(userId, SUMMARY_INTERVAL),
    ]);

    const transcript = recentHistory
      .map((m) => `${m.role === 'user' ? 'User' : 'Bot'}: ${contentToText(m.content)}`)
      .filter((line) => line.trim().length > 0)
      .join('\n');

    if (!transcript) return;

    const response = await anthropic.messages.create({
      model: MODEL_SMALL,
      max_tokens: 300,
      system: SUMMARIZATION_PROMPT,
      messages: [
        {
          role: 'user',
          content: `memory เดิม:\n${currentMemory || 'ยังไม่มีข้อมูล'}\n\nบทสนทนาล่าสุด:\n${transcript}`,
        },
      ],
    });

    const summary = response.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
      .trim();

    if (summary) {
      await db.setMemory(userId, summary);
      await db.trimHistory(userId);
      console.log(`[${userId}] memory updated (${summary.length} chars), history trimmed to last ${db.MESSAGE_RETENTION_LIMIT}`);
    }
  } catch (err) {
    console.error(`Memory summarization failed for ${userId}:`, err);
  }
}

// Matches messages like "persona: belle", "Persona:Ben", "PERSONA : Belle"
const PERSONA_COMMAND_RE = /^\s*persona\s*:\s*(ben|belle)\s*$/i;

// Matches messages like "tier: paid", "Tier:Free". Manual override for
// testing until a real payment webhook calls setTier() directly.
const TIER_COMMAND_RE = /^\s*tier\s*:\s*(paid|free)\s*$/i;

// Matches natural Thai top-up phrasing, e.g. "เติม 85 บาท", "เติม85บาท".
// Manual stand-in for a real PromptPay payment webhook — see addCredits()
// in db.js. Captures the baht amount as digits.
const TOPUP_COMMAND_RE = /^\s*เติม\s*(\d+)\s*บาท\s*$/;

// Matches a status-check request — user-facing, lets them see their own
// tier/usage/credits from inside the LINE chat itself.
const STATUS_COMMAND_RE = /^\s*(สถานะ|เช็คสถานะ|ดูสถานะ|ยอดคงเหลือ|status)\s*$/i;

// Matches natural Thai phrases anywhere in the message, e.g. "คุยกับเบนหน่อย",
// "อยากคุยกับเบลล์ค่ะ", "เปลี่ยนเป็นเบน". Intentionally not anchored/exact like
// PERSONA_COMMAND_RE above, since users won't type an exact command syntax.
// "เบน" as a substring can't accidentally match inside "เบลล์" (the character
// right after เบ differs: น vs ล), so the two patterns can't both match.
const TALK_TO_BEN_RE = /(คุยกับเบน|เปลี่ยนเป็นเบน)/;
const TALK_TO_BELLE_RE = /(คุยกับเบลล์|เปลี่ยนเป็นเบลล์)/;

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

// ---- Gender-consistent particle enforcement ----
// Thai sentence-ending politeness particles are gendered: ครับ/คับ read as
// male, ค่ะ/คะ read as female. Ben (male persona) must never say ค่ะ/คะ;
// Belle (female persona) must never say ครับ/คับ. The system prompt
// already discourages formal particles generally, but this is a
// deterministic safety net for the cases where the small/fast model
// slips one in anyway — persona voice consistency shouldn't depend on the
// model getting it right every time.
//
// Known limitation: this is a plain substring match, so it could in
// theory strip a match inside an unrelated longer word. Thai's lack of
// spaces between words makes a fully safe boundary check hard without a
// real tokenizer; given these particles are short, common, and almost
// always sentence-final in practice, the risk is low and the failure
// mode (a slightly odd sentence ending) is minor compared to the wrong-
// gender particle it prevents.
const MALE_PARTICLES_RE = /\s*(ครับ|คับ)/g;
const FEMALE_PARTICLES_RE = /\s*(ค่ะ|คะ)/g;

function enforceGenderParticles(text, persona) {
  const forbiddenRe = persona === 'belle' ? MALE_PARTICLES_RE : persona === 'ben' ? FEMALE_PARTICLES_RE : null;
  if (!forbiddenRe) return text;

  return text
    .replace(forbiddenRe, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+\|\|\|/g, '|||')
    .replace(/\|\|\|\s+/g, '|||')
    .trim();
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
function messageLimitForTier(tier) {
  return tier === 'paid' ? db.PAID_MESSAGE_LIMIT : db.FREE_MESSAGE_LIMIT;
}

function imageLimitForTier(tier) {
  return tier === 'paid' ? db.PAID_IMAGE_LIMIT : db.FREE_IMAGE_LIMIT;
}

// Fixed, persona-flavored reply for a user who has hit their daily
// message cap (free or paid — both are gated now, paid just has a much
// higher ceiling). Deliberately NOT generated by Claude — this must fire
// with zero API cost. Free tier gets nudged toward the 30-Day Reset; paid
// tier (already subscribed) just gets pointed at credit top-up instead.
// Passed through enforceGenderParticles too even though these strings are
// hand-written and already compliant — cheap insurance if they're ever
// edited later without re-checking.
function blockedMessage(persona, tier) {
  const text =
    tier === 'paid'
      ? persona === 'belle'
        ? 'ข้อความวันนี้เต็มโควตาแล้วนะ 🙂|||เติมเครดิตเพิ่มได้เลย หรือคุยกันใหม่พรุ่งนี้นะ'
        : 'ข้อความวันนี้เต็มโควตาแล้ว|||เติมเครดิตเพิ่มได้ หรือพรุ่งนี้คุยกันใหม่'
      : persona === 'belle'
        ? 'ข้อความฟรีวันนี้ครบแล้วนะ 🙂|||อยากคุยกันต่อ ลองดู 30-Day Bettr Reset ดูไหม หรือพรุ่งนี้คุยฟรีได้อีกนะ'
        : 'ข้อความฟรีวันนี้หมดแล้ว|||อยากคุยต่อ ลองดู 30-Day Bettr Reset ได้นะ หรือพรุ่งนี้คุยฟรีได้อีก';
  return enforceGenderParticles(text, persona);
}

// Separate canned reply for hitting the image-specific daily cap. Only
// fires when the tier's image limit is exceeded — the user's general
// message quota may still have room; this only blocks sending MORE
// images, not the conversation itself.
function imageBlockedMessage(persona, tier) {
  const limit = imageLimitForTier(tier);
  const text =
    tier === 'paid'
      ? persona === 'belle'
        ? `รูปวันนี้ครบโควตาแล้วนะ (${limit} รูป) 🙂|||เติมเครดิตเพิ่มได้ หรือเล่าให้ฟังแทนได้เลย`
        : `รูปวันนี้ครบ ${limit} รูปแล้ว|||เติมเครดิตเพิ่มได้ หรือพิมพ์เล่าแทนได้นะ`
      : persona === 'belle'
        ? `รูปฟรีวันนี้ครบแล้วนะ (${limit} รูป) 🙂|||เล่าให้ฟังแทนได้เลย หรือลอง 30-Day Bettr Reset ดูไหม`
        : `รูปฟรีวันนี้ครบ ${limit} รูปแล้ว|||พิมพ์เล่าแทนได้นะ หรือลอง 30-Day Bettr Reset ดู`;
  return enforceGenderParticles(text, persona);
}

function contentHasImage(content) {
  return Array.isArray(content) && content.some((block) => block.type === 'image');
}

async function getClaudeReply(userId, content) {
  const [persona, tier, memory] = await Promise.all([
    db.getPersona(userId),
    db.getTier(userId),
    db.getMemory(userId),
  ]);

  await db.pushMessage(userId, 'user', content, persona);

  const isImage = contentHasImage(content);
  const { messageCount, imageCount } = await db.incrementCounters(userId, isImage);

  // Hard cutoffs — apply to BOTH tiers now, paid just has a much higher
  // ceiling (100 messages/20 images per day vs free's 8/2). Before
  // actually blocking, try spending purchased credit balance (in บาท —
  // see "เติม X บาท" command below) — if the user has enough, the
  // message goes through normally instead of being blocked. Overflow
  // cost is tier + type specific per the pricing sheet. Message-limit
  // check takes priority over the image-limit check: if they're out of
  // messages entirely, that's the more relevant thing to tell them.
  const messageOverflowCost =
    tier === 'paid' ? db.PAID_OVERFLOW_MESSAGE_COST_BAHT : db.FREE_OVERFLOW_MESSAGE_COST_BAHT;
  const imageOverflowCost =
    tier === 'paid' ? db.PAID_OVERFLOW_IMAGE_COST_BAHT : db.FREE_OVERFLOW_IMAGE_COST_BAHT;
  const messageLimit = messageLimitForTier(tier);
  const imageLimit = imageLimitForTier(tier);

  if (messageCount > messageLimit) {
    const remainingCredits = await db.spendCredit(userId, messageOverflowCost);
    if (remainingCredits === null) {
      const reply = blockedMessage(persona, tier);
      await db.pushMessage(userId, 'assistant', reply, persona);
      console.log(`[${userId}] persona=${persona} tier=${tier} BLOCKED (message_count=${messageCount}/${messageLimit}, insufficient credit for ${messageOverflowCost} บาท)`);
      return reply;
    }
    console.log(`[${userId}] persona=${persona} tier=${tier} over message limit, spent ${messageOverflowCost} บาท (remaining=${remainingCredits} บาท)`);
  }

  if (isImage && imageCount > imageLimit) {
    const remainingCredits = await db.spendCredit(userId, imageOverflowCost);
    if (remainingCredits === null) {
      const reply = imageBlockedMessage(persona, tier);
      await db.pushMessage(userId, 'assistant', reply, persona);
      console.log(`[${userId}] persona=${persona} tier=${tier} IMAGE BLOCKED (image_count=${imageCount}/${imageLimit}, insufficient credit for ${imageOverflowCost} บาท)`);
      return reply;
    }
    console.log(`[${userId}] persona=${persona} tier=${tier} over image limit, spent ${imageOverflowCost} บาท (remaining=${remainingCredits} บาท)`);
  }

  const system = buildSystemBlocks({
    persona,
    userMemory: memoryForTier(memory, tier),
    programState: 'none',
    includeProgram: false,
  });

  const model = selectModel(content, tier);
  const history = await db.getHistory(userId, historyLimitForTier(tier), persona);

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

  console.log(`[${userId}] persona=${persona} tier=${tier} model=${model} history=${history.length} cache_read=${response.usage?.cache_read_input_tokens ?? 0} cache_write=${response.usage?.cache_creation_input_tokens ?? 0}`);

  const reply = enforceGenderParticles(sanitizeReply(rawReply), persona);

  await db.pushMessage(userId, 'assistant', reply, persona);

  // Fire-and-forget: don't make the user wait on a background memory
  // update. summarizeMemory() handles its own errors internally.
  if (messageCount % SUMMARY_INTERVAL === 0) {
    summarizeMemory(userId);
  }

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
// the persona-switch / tier commands inline (single immediate reply, no
// Claude call needed), or hands normal text/image content off to the
// debounce buffer. It never awaits a Claude call directly, so the webhook
// route below can ack LINE quickly and avoid triggering redelivery.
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
      await db.setPersona(userId, persona);
      const confirmText = enforceGenderParticles(
        persona === 'belle'
          ? 'เปลี่ยนเป็นเบลล์แล้วนะ 🙂 คุยกันต่อได้เลย'
          : 'เปลี่ยนเป็นเบนแล้วนะ คุยกันต่อได้เลย',
        persona
      );
      return client.replyMessage(event.replyToken, {
        type: 'text',
        text: confirmText,
      });
    }

    // Manual tier override for testing before a real payment webhook is
    // wired up to call db.setTier() directly. Also the direct control
    // point for model routing and history-limit behavior, both of which
    // are tier-based now.
    const tierMatch = text.match(TIER_COMMAND_RE);
    if (tierMatch) {
      const tier = tierMatch[1].toLowerCase();
      await db.setTier(userId, tier);
      return client.replyMessage(event.replyToken, {
        type: 'text',
        text: `ตั้ง tier เป็น "${tier}" แล้ว (ใช้สำหรับเทสต์)`,
      });
    }

    // ═══════════════════════════════════════════════════════════════
    // TODO (TEST-ONLY — DELETE THIS ENTIRE HANDLER BLOCK THE MOMENT A
    // REAL PAYMENT SYSTEM EXISTS): this lets ANYONE top up their own
    // credit balance just by typing a message — there is NO payment
    // verification whatsoever. It exists purely so the overflow-credit
    // spending logic (see getClaudeReply above) can be tested before
    // PromptPay/LINE Pay integration is built. Replace this with a real
    // payment webhook handler (see db.addCredits() — that function stays,
    // only this chat-command trigger needs to go) before this ships to
    // real users, or anyone can grant themselves unlimited free usage.
    // ═══════════════════════════════════════════════════════════════
    const topupMatch = text.match(TOPUP_COMMAND_RE);
    if (topupMatch) {
      const baht = parseInt(topupMatch[1], 10);

      if (baht < db.MIN_TOPUP_BAHT) {
        return client.replyMessage(event.replyToken, {
          type: 'text',
          text: `เติมขั้นต่ำ ${db.MIN_TOPUP_BAHT} บาทนะ (พิมพ์ "เติม ${db.MIN_TOPUP_BAHT} บาท" ขึ้นไป)`,
        });
      }

      // credit_balance is denominated directly in บาท now — no unit
      // conversion needed, 1 บาท top-up = 1.00 credit_balance.
      const newBalance = await db.addCredits(userId, baht);
      return client.replyMessage(
        event.replyToken,
        toLineMessages(`เติมเครดิตแล้ว ${baht} บาท|||ยอดคงเหลือตอนนี้ ${newBalance} บาท (ใช้สำหรับเทสต์ ยังไม่ใช่การชำระเงินจริง — ไม่มีวันหมดอายุ)`)
      );
    }

    // User-facing status check — tier, message/image usage this period,
    // and credit balance. Read-only, no state changes, so it's safe to
    // resolve directly without going through db.incrementCounters at all.
    const statusMatch = text.match(STATUS_COMMAND_RE);
    if (statusMatch) {
      const [persona, tier, messageCount, imageCount, credits] = await Promise.all([
        db.getPersona(userId),
        db.getTier(userId),
        db.getMessageCount(userId),
        db.getImageCount(userId),
        db.getCredits(userId),
      ]);

      const personaLabel = persona === 'belle' ? 'เบลล์' : 'เบน';
      const tierLabel = tier === 'paid' ? 'Paid' : 'Free';
      const messageLimit = messageLimitForTier(tier);
      const imageLimit = imageLimitForTier(tier);

      const lines = [
        `กำลังคุยกับ: ${personaLabel}`,
        `Tier: ${tierLabel}`,
        `ข้อความวันนี้: ${messageCount}/${messageLimit}`,
        `รูปภาพวันนี้: ${imageCount}/${imageLimit}`,
        `เครดิตคงเหลือ: ${credits} บาท`,
      ];

      return client.replyMessage(event.replyToken, toLineMessages(lines.join('|||')));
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

db.initSchema()
  .then(() => {
    app.listen(port, () => {
      console.log(`Server listening on port ${port}`);
      console.log(`Webhook endpoint: /webhook`);
    });
  })
  .catch((err) => {
    console.error('Failed to initialize DB schema, exiting:', err);
    process.exit(1);
  });