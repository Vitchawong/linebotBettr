require('dotenv').config();
const express = require('express');
const line = require('@line/bot-sdk');
const Anthropic = require('@anthropic-ai/sdk');

// ---- Config ----
const lineConfig = {
  channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN,
  channelSecret: process.env.LINE_CHANNEL_SECRET,
};

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

const SYSTEM_PROMPT =
  'You are a friendly, helpful assistant chatting with users on LINE. ' +
  'Keep replies concise (a few sentences) since this is a chat app, not an essay format.';

// Simple in-memory conversation history per user. This resets whenever
// Render restarts the service (e.g. on redeploy, or after idling on the
// free tier). Fine for getting started; swap for a database later if you
// want history to survive restarts.
const conversations = new Map();
const MAX_HISTORY_MESSAGES = 20;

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

// ---- Claude call ----
async function getClaudeReply(userId, userText) {
  pushToHistory(userId, 'user', userText);

  const response = await anthropic.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 500,
    system: SYSTEM_PROMPT,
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
  if (event.type !== 'message' || event.message.type !== 'text') {
    return null;
  }

  const userId = event.source.userId || 'unknown-user';
  const userText = event.message.text;

  console.log(`Message from ${userId}: ${userText}`);

  let replyText;
  try {
    replyText = await getClaudeReply(userId, userText);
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
