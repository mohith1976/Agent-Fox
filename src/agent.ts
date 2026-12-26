import type { ExtractedIncomingMessage } from './whatsapp.js';

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

const SYSTEM_PROMPT =
  'You are Agent Fox, a concise and helpful personal finance AI assistant chatting with the user over WhatsApp. Keep replies clear, friendly, and formatted nicely for mobile WhatsApp reading.';

const MAX_HISTORY_PER_USER = 20;
const conversationHistory = new Map<string, ChatMessage[]>();

function getAzureAiConfig() {
  const projectEndpoint = (process.env.AZURE_AI_PROJECT_ENDPOINT ?? '').replace(/\/+$/, '');
  const apiKey = process.env.AZURE_AI_API_KEY ?? '';
  const deployment = process.env.AZURE_AI_DEPLOYMENT || 'gpt-5-mini';
  return { projectEndpoint, apiKey, deployment };
}

function appendHistory(userId: string, message: ChatMessage): ChatMessage[] {
  const history = conversationHistory.get(userId) ?? [];
  history.push(message);
  if (history.length > MAX_HISTORY_PER_USER) {
    history.splice(0, history.length - MAX_HISTORY_PER_USER);
  }
  conversationHistory.set(userId, history);
  return history;
}

async function callAzureAi(messages: ChatMessage[]): Promise<string> {
  const { projectEndpoint, apiKey, deployment } = getAzureAiConfig();
  if (!projectEndpoint || !apiKey) {
    throw new Error('Missing AZURE_AI_PROJECT_ENDPOINT or AZURE_AI_API_KEY');
  }

  const url = `${projectEndpoint}/openai/v1/chat/completions`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'api-key': apiKey,
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: deployment,
      messages,
      temperature: 1, // gpt-5-mini only supports default temperature
    }),
  });

  const data = (await response.json().catch(() => ({}))) as {
    choices?: Array<{ message?: { content?: string } }>;
    error?: unknown;
  };

  if (!response.ok) {
    throw new Error(`Azure AI error (${response.status}): ${JSON.stringify(data)}`);
  }

  const content = data.choices?.[0]?.message?.content?.trim();
  if (!content) {
    throw new Error('Azure AI returned an empty completion');
  }

  return content;
}

/**
 * Generates an Agent Fox reply using Azure AI Foundry (`gpt-5-mini`).
 */
export async function handleIncomingMessage(
  message: ExtractedIncomingMessage,
): Promise<string> {
  if (message.type !== 'text' || !message.text) {
    const name = message.senderName ? ` ${message.senderName}` : '';
    return `Hi${name}! I received your ${message.type} message. Please send a text message for now.`;
  }

  const userText = message.text.trim();
  const userLabel = message.senderName ? `[${message.senderName}] ` : '';
  const history = appendHistory(message.from, {
    role: 'user',
    content: `${userLabel}${userText}`,
  });

  const reply = await callAzureAi([
    { role: 'system', content: SYSTEM_PROMPT },
    ...history,
  ]);

  appendHistory(message.from, { role: 'assistant', content: reply });
  return reply;
}
