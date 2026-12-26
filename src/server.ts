import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import { handleIncomingMessage } from './agent.js';
import {
  extractIncomingMessages,
  markWhatsAppMessageRead,
  sendWhatsAppTextMessage,
  verifyWebhookSignature,
  type WhatsAppConfig,
  type WhatsAppWebhookPayload,
} from './whatsapp.js';

interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

const port = Number(process.env.PORT) || 3009;
const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN ?? '';
const appSecret = process.env.WHATSAPP_APP_SECRET ?? '';

const whatsappConfig: WhatsAppConfig = {
  apiVersion: process.env.WHATSAPP_API_VERSION || 'v25.0',
  phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID ?? '',
  accessToken: process.env.WHATSAPP_ACCESS_TOKEN ?? '',
};

if (!verifyToken || !whatsappConfig.phoneNumberId || !whatsappConfig.accessToken) {
  console.warn(
    '[whatsapp] Missing one or more env vars: WHATSAPP_VERIFY_TOKEN, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_ACCESS_TOKEN',
  );
}

// Keep a bounded set of recently processed message IDs to ignore Meta retry duplicates.
const processedMessageIds = new Set<string>();
const MAX_TRACKED_IDS = 1000;

function trackMessageId(messageId: string): boolean {
  if (processedMessageIds.has(messageId)) {
    return false;
  }
  if (processedMessageIds.size >= MAX_TRACKED_IDS) {
    const oldest = processedMessageIds.values().next().value;
    if (oldest) {
      processedMessageIds.delete(oldest);
    }
  }
  processedMessageIds.add(messageId);
  return true;
}

const app = express();

app.use(
  express.json({
    verify: (req: RawBodyRequest, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.get('/health', (_req: Request, res: Response) => {
  res.status(200).json({
    ok: true,
    service: 'agent-fox-whatsapp',
    configured: Boolean(
      verifyToken && whatsappConfig.phoneNumberId && whatsappConfig.accessToken,
    ),
    aiConfigured: Boolean(
      process.env.AZURE_AI_PROJECT_ENDPOINT && process.env.AZURE_AI_API_KEY,
    ),
  });
});

app.get('/privacy', (_req: Request, res: Response) => {
  res
    .status(200)
    .type('html')
    .send(
      `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Agent Fox — Privacy Policy</title></head>
<body>
  <h1>Agent Fox Privacy Policy</h1>
  <p>Agent Fox is a personal finance assistant currently running in private developer testing via the WhatsApp Cloud API.</p>
  <p>Messages sent to the Agent Fox test number are processed solely to generate responses for the authenticated developer test user and are not shared with third parties.</p>
</body>
</html>`,
    );
});

app.get('/webhook', (req: Request, res: Response) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && typeof token === 'string' && verifyToken && token === verifyToken) {
    console.log('[webhook] Verification challenge succeeded');
    res.status(200).send(typeof challenge === 'string' ? challenge : '');
    return;
  }

  console.warn('[webhook] Verification failed', { mode });
  res.sendStatus(403);
});

app.post('/webhook', (req: RawBodyRequest, res: Response) => {
  if (appSecret) {
    const signature = req.header('x-hub-signature-256');
    if (!req.rawBody || !verifyWebhookSignature(req.rawBody, signature, appSecret)) {
      console.warn('[webhook] Invalid X-Hub-Signature-256');
      res.sendStatus(401);
      return;
    }
  }

  const payload = req.body as WhatsAppWebhookPayload;
  const incomingMessages = extractIncomingMessages(payload);

  // Acknowledge immediately so Meta does not retry delivery.
  res.status(200).send('EVENT_RECEIVED');

  for (const message of incomingMessages) {
    if (!trackMessageId(message.messageId)) {
      continue;
    }

    void processMessage(message);
  }
});

async function processMessage(
  message: ReturnType<typeof extractIncomingMessages>[number],
): Promise<void> {
  console.log(
    `[whatsapp] Incoming ${message.type} from ${message.from}: ${message.text ?? '<non-text>'}`,
  );

  try {
    await markWhatsAppMessageRead(whatsappConfig, message.messageId).catch((err) => {
      console.warn('[whatsapp] Failed to mark message as read:', err);
    });

    const replyText = await handleIncomingMessage(message);
    await sendWhatsAppTextMessage(
      whatsappConfig,
      message.from,
      replyText,
      message.messageId,
    );

    console.log(`[whatsapp] Replied to ${message.from}`);
  } catch (error) {
    console.error('[whatsapp] Failed to handle incoming message:', error);
  }
}

app.listen(port, () => {
  console.log(`[agent-fox] WhatsApp webhook server listening on http://localhost:${port}`);
});
