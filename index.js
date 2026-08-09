require('dotenv').config();
const express = require('express');
const line = require('@line/bot-sdk');
const Anthropic = require('@anthropic-ai/sdk');
const { buildSystemPrompt } = require('./prompts');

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
// blocks (e.g. an image block, optionally alongside a text block).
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
    max_tokens: 400,
    system,
    messages: getHistory(userId),
  });

  const reply = response.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim();

  pushToHistory(userId, 'assistant', reply);
  return reply;
}

// ---- LINE event handling ----
async function handleEvent(event) {
  if (event.type !== 'message') {
    return null;
  }

  const userId = event.source.userId || 'unknown-user';
  let content;

  if (event.message.type === 'text') {
    content = event.message.text;
    console.log(`Message from ${userId}: ${content}`);

    const personaMatch = content.match(PERSONA_COMMAND_RE);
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
  } else if (event.message.type === 'image') {
    console.log(`Image message from ${userId}: ${event.message.id}`);
    try {
      const imageBlock = await getImageContentBlock(event.message.id);
      content = [imageBlock];
    } catch (err) {
      console.error('Failed to fetch image from LINE:', err);
      return client.replyMessage(event.replyToken, {
        type: 'text',
        text: "Sorry, I couldn't load that image. Please try sending it again.",
      });
    }
  } else {
    // Unsupported message type (video, audio, sticker, location, etc.)
    return null;
  }

  let replyText;
  try {
    replyText = await getClaudeReply(userId, content);
    console.log(`Reply to ${userId}: ${replyText}`);
  } catch (err) {
    console.error('Claude API error:', err);
    replyText = 'Sorry, something went wrong on my end. Please try again in a moment.';
  }

  return client.replyMessage(event.replyToken, {
    type: 'text',
    text: replyText,
  });
}

// ---- Express app ----
const app = express();
const client = new line.Client(lineConfig);

// The LINE middleware validates the signature and needs the RAW body,
// so this route must NOT have express.json() applied before it.
app.post('/webhook', line.middleware(lineConfig), (req, res) => {
  console.log(`Incoming webhook: ${req.body.events?.length || 0} event(s)`);
  Promise.all(req.body.events.map(handleEvent))
    .then((result) => res.json(result))
    .catch((err) => {
      console.error('Webhook handler error:', err);
      res.status(500).end();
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