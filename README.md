# LINE Claude Bot (Render)

An AI chatbot for LINE, powered by Anthropic's Claude API, deployed as an always-on server on Render.

## Why Render instead of Vercel

Render runs your `index.js` as one continuously-running process, just like `npm start` did on your laptop — so:
- Logs stream live and stay visible, no 5-minute CLI cutoff, no serverless cold starts
- No `api/webhook.js` restructuring, no raw-body workarounds — this is the same Express app style as local
- Trade-off: the free tier spins the service down after ~15 minutes of no traffic, and the next request takes 30-60 seconds to wake it back up. Fine for testing; for always-instant replies later, a paid tier (~$7/mo) keeps it always warm.

## 1. Push this project to GitHub

Render deploys from a Git repo. If you don't already have one:
```bash
git init
git add .
git commit -m "Initial commit"
```
Create a new repo on GitHub, then:
```bash
git remote add origin https://github.com/YOUR_USERNAME/YOUR_REPO.git
git push -u origin main
```

## 2. Create a LINE Messaging API channel (skip if already done)

1. https://developers.line.biz/console/ → create a **Provider** → create a **Channel** → **Messaging API**.
2. **Basic settings** tab → copy the **Channel secret**.
3. **Messaging API** tab → "Channel access token" → **Issue** → copy the token.
4. On that tab, turn OFF "Auto-reply messages" and "Greeting messages" via the linked LINE Official Account Manager.

## 3. Create the Render service

1. Go to https://render.com and sign up / log in (GitHub login is easiest).
2. Click **New** → **Web Service**.
3. Connect your GitHub account and select the repo you just pushed.
4. Fill in:
   - **Name**: anything, e.g. `line-claude-bot`
   - **Region**: closest to you
   - **Branch**: `main`
   - **Runtime**: Node
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Instance Type**: Free (or paid if you want no spin-down)
5. Under **Environment Variables**, add:
   - `LINE_CHANNEL_ACCESS_TOKEN`
   - `LINE_CHANNEL_SECRET`
   - `ANTHROPIC_API_KEY`
6. Click **Create Web Service**. Render will build and deploy — watch the live log output right on this page.

## 4. Get your URL and set the webhook

Once deployed, Render shows your live URL at the top, e.g. `https://line-claude-bot.onrender.com`.

Your webhook endpoint is:
```
https://line-claude-bot.onrender.com/webhook
```

In LINE Developers Console → your channel → **Messaging API** tab → **Webhook settings** → **Edit** → paste that URL → **Update** → **Verify**. Make sure **"Use webhook"** is toggled ON.

## 5. Chat with your bot

Scan the QR code on the **Messaging API** tab with the LINE app, then send a message.

## Watching logs (the whole point of switching)

On the Render dashboard, open your service → the **Logs** tab. It streams continuously and stays open — no time limit, no manual refresh, no filters to fight with. You'll see:
```
Server listening on port 10000
Webhook endpoint: /webhook
Incoming webhook: 1 event(s)
Message from U1a2b3c...: hi
Reply to U1a2b3c...: Hi there! How can I help you today?
```
right as it happens.

## Redeploying after code changes

```bash
git add .
git commit -m "your change"
git push
```
Render auto-redeploys on every push to your connected branch — no separate deploy command needed.

## Notes

- **Free tier spin-down**: after ~15 min idle, the service sleeps; the next message will be slow (30-60s) while it wakes up, then normal after that. This can make a Verify attempt in LINE time out if the service was asleep — try Verify twice if the first one fails.
- **Conversation memory**: stored in memory per user, resets on redeploy or spin-down/wake cycles. For persistent memory, add a database later (same idea as the Redis approach from the Vercel version).
- **Model**: `claude-sonnet-4-6`, set in `index.js` inside `getClaudeReply`.
