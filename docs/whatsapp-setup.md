# Agent Fox — WhatsApp Cloud API Setup & Production Handoff Guide

This document summarizes the current **developer testing setup** for Agent Fox on Meta's WhatsApp Cloud API and lists every URL, token, ID, and setting you will need to update when moving to production or integrating the full Agent Fox workflow.

---

## 1. Current Testing Setup Snapshot

| Item | Current Value (Testing) | Where It Lives |
| --- | --- | --- |
| **Meta App Name / ID** | `agent-fox` / `1512920004103721` | Meta for Developers |
| **Business Portfolio ID** | `1610982467128467` | Meta Business Settings |
| **Access Token Type** | Permanent System User (`user_1`, `expires_at: 0`) | `.env` (`WHATSAPP_ACCESS_TOKEN`) |
| **App Publish Status** | `Published` (required so Meta delivers real incoming webhooks) | Meta App → **Publish** |
| **WABA Webhook App Subscription** | `agent-fox` subscribed to `1575561071051602/subscribed_apps` | Graph API (`POST /<WABA_ID>/subscribed_apps`) |
| **WhatsApp Test Number** | `+1 (555) 661-5481` | Meta App → **WhatsApp → Step 1. Try it out** |
| **Phone Number ID** | `1515320128334779` | `.env` (`WHATSAPP_PHONE_NUMBER_ID`) |
| **WhatsApp Business Account ID** | `1575561071051602` | Meta App → **WhatsApp → Step 1. Try it out** |
| **Verified Test Recipient** | `+91 96427 25462` | Meta App → **Step 1 → Manage phone number list** |
| **Graph API Version** | `v25.0` (webhook fields on `v27.0`) | `.env` (`WHATSAPP_API_VERSION`) |
| **Local Server Port** | `3009` | `.env` (`PORT=3009`) |
| **Webhook Callback URL (Temporary Tunnel)** | `https://micro-timothy-depot-responsibilities.trycloudflare.com/webhook` | Meta App → **Step 2 → Configure Webhooks** |
| **Webhook Verify Token** | Stored in `.env` (`WHATSAPP_VERIFY_TOKEN`) | `.env` & Meta **Configure Webhooks** |
| **Webhook App Secret** | Left empty in `.env` (`WHATSAPP_APP_SECRET=`) | `.env` & Meta **App settings → Basic** |
| **Privacy Policy URL (Temporary)** | `https://micro-timothy-depot-responsibilities.trycloudflare.com/privacy` | Meta **App settings → Basic** |
| **LLM Backend** | Azure AI Foundry (`gpt-5-mini`, `temperature: 1`) | `.env` (`AZURE_AI_PROJECT_ENDPOINT`, `AZURE_AI_API_KEY`, `AZURE_AI_DEPLOYMENT`) |

---

## 2. How the Current Codebase Works

- [package.json](../package.json) / [tsconfig.json](../tsconfig.json): TypeScript ESM setup (`npm run dev`, `npm run typecheck`, `npm run build`, `npm start`).
- [src/server.ts](../src/server.ts):
  - `GET /health`: Returns server, WhatsApp env, and Azure AI configuration status.
  - `GET /privacy`: Temporary HTML privacy notice used so Meta allows publishing the app during testing.
  - `GET /webhook`: Responds to Meta's `hub.mode=subscribe` + `hub.verify_token` challenge.
  - `POST /webhook`: Optionally verifies `X-Hub-Signature-256` (when `WHATSAPP_APP_SECRET` is set), returns `200 EVENT_RECEIVED` immediately, deduplicates message IDs in memory, marks messages as read, calls `handleIncomingMessage()`, and sends the reply back via the Graph API.
- [src/whatsapp.ts](../src/whatsapp.ts): Typed webhook payload parser, HMAC signature verifier, `sendWhatsAppTextMessage()`, and `markWhatsAppMessageRead()`.
- [src/agent.ts](../src/agent.ts): Calls `${AZURE_AI_PROJECT_ENDPOINT}/openai/v1/chat/completions` with `AZURE_AI_DEPLOYMENT` (`gpt-5-mini`) and keeps up to 20 messages of per-user in-memory chat history.

---

## 3. Free Tier & Pricing Rules to Keep in Mind

- **Sandbox (Test Number `+1 (555) 661-5481`):**
  - Free for development and testing with up to **5 verified recipient numbers** (no credit card required).
  - You must initiate or reply within a **24-hour customer service window** for free-form text messages (or send pre-approved templates).
- **Production (Your Own Dedicated Number):**
  - **Cloud API access:** Free directly from Meta (no monthly platform fee).
  - **User → Agent messages:** Always free.
  - **Agent → User replies inside the 24h window (`Service` messages):** First **1,000 service messages/month** per phone number are free; extra messages are billed per message by country.
  - **Proactive messages (>24h after user's last message):** Require approved **Template messages** (`Utility` / `Marketing` / `Authentication`) and are billed per delivered message.
  - **Billing requirement:** Production requires a valid payment method on your Meta Business Portfolio so delivery doesn't stop after the 1,000/month free allowance.

---

## 4. Checklist: What to Update When Moving Beyond Temporary Testing

### A. Replace the Temporary Cloudflare Tunnel URL (High Priority)
The current `*.trycloudflare.com` URL stops working as soon as the `cloudflared` process exits or restarts.

1. Deploy the backend to a permanent HTTPS host (e.g., Railway, Render, Fly.io, AWS, or your own VPS/reverse proxy) **or** use a named Cloudflare Tunnel / paid ngrok domain.
2. Update **Meta App → WhatsApp → Step 2. Production setup → Configure Webhooks**:
   - **Callback URL:** `https://<your-permanent-domain>/webhook`
   - **Verify token:** Generate a strong production secret and match it to `WHATSAPP_VERIFY_TOKEN` in `.env`
   - Confirm **`messages`** stays **Subscribed**
3. Update **Meta App → App settings → Basic**:
   - **Privacy Policy URL:** Replace `https://.../privacy` with your real privacy policy URL (`https://<your-permanent-domain>/privacy` or your website's `/privacy`).
   - *(Optional)* Add **Terms of Service URL**, **User data deletion URL**, **App icon**, and **Category**.

### B. Access Token (`WHATSAPP_ACCESS_TOKEN`) — Already Permanent!
A non-expiring **System User** token (`user_1`, `expires_at: 0`) with `whatsapp_business_messaging` and `whatsapp_business_management` is already generated and saved in `.env`.
- If you ever switch to a **new production WhatsApp Business Account (WABA)**, assign that new WABA to `user_1` in [Meta Business Settings](https://business.facebook.com/settings/) **and** subscribe your app to the new WABA's webhooks:
  ```powershell
  curl.exe -X POST "https://graph.facebook.com/v25.0/<NEW_WABA_ID>/subscribed_apps" -H "Authorization: Bearer <WHATSAPP_ACCESS_TOKEN>"
  ```
- *(Without calling `POST /<WABA_ID>/subscribed_apps`, Meta's dashboard only delivers webhooks internally to its `WA DevX Webhook Events 1P App` and not to your `/webhook` endpoint.)*

### C. Enable Webhook Signature Verification (`WHATSAPP_APP_SECRET`)
Currently `WHATSAPP_APP_SECRET` is empty, so `POST /webhook` skips HMAC validation. Before exposing the server publicly in production:

1. Go to **Meta App → App settings → Basic → App secret → Show** (re-enter your Facebook password).
2. Set `WHATSAPP_APP_SECRET=<your_app_secret>` in `.env`.
3. Restart the server—`src/server.ts` will automatically enforce `X-Hub-Signature-256` on every `POST /webhook`.

### D. Switch From Meta's Test Number to Your Own Phone Number
When you want users (or yourself on a permanent number) to message your own business number instead of `+1 (555) 661-5481`:

1. Acquire a **dedicated phone number** (SIM or virtual number) that is **not** currently active on the WhatsApp or WhatsApp Business mobile app.
2. In Meta App → **WhatsApp → Step 2. Production setup → Add phone number**:
   - Register and verify the number via SMS/Voice OTP.
   - Update `.env` with the new **Phone Number ID** (`WHATSAPP_PHONE_NUMBER_ID=<new_id>`).
3. Add a payment method in **Meta Business Settings → Billing & payments** and link it to WhatsApp Account `1575561071051602`.
4. Complete **Step 3. Business verification** (and **App Review** for `whatsapp_business_messaging` if non-test/public users will message the bot).

### E. Wire the Full Agent Fox Logic
When replacing the temporary LLM chat in `src/agent.ts`:
- Replace `handleIncomingMessage()` in [src/agent.ts](../src/agent.ts) with your full Agent Fox workflow (intent classification, PostgreSQL/Redis state, Excel/S3 workbook tools, etc.).
- Replace the in-memory `conversationHistory` and `processedMessageIds` maps with Redis/PostgreSQL persistence so state survives restarts.
- Support media/voice/document messages if needed by fetching media URLs via `GET https://graph.facebook.com/v25.0/<media_id>` with your `WHATSAPP_ACCESS_TOKEN`.

---

## 5. Useful Local Commands

```powershell
# Type-check and compile TypeScript
npm run typecheck
npm run build

# Run in development (auto-reloads on src/ changes)
npm run dev

# Run compiled production server
npm start
```

Check local & public health:
```powershell
Invoke-RestMethod http://localhost:3009/health
```
