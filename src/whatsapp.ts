import crypto from 'node:crypto';

export interface WhatsAppConfig {
  apiVersion: string;
  phoneNumberId: string;
  accessToken: string;
}

export interface WhatsAppContact {
  wa_id: string;
  profile?: {
    name?: string;
  };
}

export interface WhatsAppIncomingMessage {
  id: string;
  from: string;
  timestamp: string;
  type: string;
  text?: {
    body: string;
  };
}

export interface WhatsAppWebhookPayload {
  object?: string;
  entry?: Array<{
    id?: string;
    changes?: Array<{
      field?: string;
      value?: {
        messaging_product?: string;
        metadata?: {
          display_phone_number?: string;
          phone_number_id?: string;
        };
        contacts?: WhatsAppContact[];
        messages?: WhatsAppIncomingMessage[];
        statuses?: Array<Record<string, unknown>>;
      };
    }>;
  }>;
}

export interface ExtractedIncomingMessage {
  messageId: string;
  from: string;
  senderName?: string;
  type: string;
  text?: string;
}

/**
 * Verifies Meta's `X-Hub-Signature-256` HMAC-SHA256 header against the raw request body.
 */
export function verifyWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  appSecret: string,
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) {
    return false;
  }

  const receivedHex = signatureHeader.slice('sha256='.length);
  const expectedHex = crypto
    .createHmac('sha256', appSecret)
    .update(rawBody)
    .digest('hex');

  const receivedBuf = Buffer.from(receivedHex, 'utf8');
  const expectedBuf = Buffer.from(expectedHex, 'utf8');

  if (receivedBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(receivedBuf, expectedBuf);
}

/**
 * Flattens Meta's nested webhook payload into individual incoming messages.
 */
export function extractIncomingMessages(
  payload: WhatsAppWebhookPayload,
): ExtractedIncomingMessage[] {
  if (payload.object !== 'whatsapp_business_account' || !payload.entry) {
    return [];
  }

  const results: ExtractedIncomingMessage[] = [];

  for (const entry of payload.entry) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      if (!value?.messages?.length) {
        continue;
      }

      const contactNames = new Map<string, string>();
      for (const contact of value.contacts ?? []) {
        if (contact.wa_id && contact.profile?.name) {
          contactNames.set(contact.wa_id, contact.profile.name);
        }
      }

      for (const message of value.messages) {
        results.push({
          messageId: message.id,
          from: message.from,
          senderName: contactNames.get(message.from),
          type: message.type,
          text: message.text?.body,
        });
      }
    }
  }

  return results;
}

async function postMessagesApi(
  config: WhatsAppConfig,
  body: Record<string, unknown>,
): Promise<unknown> {
  const url = `https://graph.facebook.com/${config.apiVersion}/${config.phoneNumberId}/messages`;

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      ...body,
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      `WhatsApp API error (${response.status}): ${JSON.stringify(data)}`,
    );
  }

  return data;
}

/**
 * Sends a free-form text message within an open 24-hour customer service window.
 */
export async function sendWhatsAppTextMessage(
  config: WhatsAppConfig,
  to: string,
  text: string,
  replyToMessageId?: string,
): Promise<unknown> {
  const payload: Record<string, unknown> = {
    recipient_type: 'individual',
    to,
    type: 'text',
    text: {
      preview_url: false,
      body: text,
    },
  };

  if (replyToMessageId) {
    payload.context = { message_id: replyToMessageId };
  }

  return postMessagesApi(config, payload);
}

/**
 * Marks an incoming WhatsApp message as read (blue ticks).
 */
export async function markWhatsAppMessageRead(
  config: WhatsAppConfig,
  messageId: string,
): Promise<void> {
  await postMessagesApi(config, {
    status: 'read',
    message_id: messageId,
  });
}
