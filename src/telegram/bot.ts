export interface InlineKeyboardButton {
  text: string;
  callback_data?: string;
  url?: string;
}

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
}

export interface SendMessageOptions {
  replyMarkup?: InlineKeyboardMarkup;
  parseMode?: 'HTML' | 'MarkdownV2';
  disableWebPagePreview?: boolean;
}

interface TelegramApiResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: {
    retry_after?: number;
  };
}

export interface TelegramCallOptions {
  timeoutMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  retryOnTransportError?: boolean;
  sleep?: (ms: number) => Promise<void>;
}

const defaultTelegramSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function telegramApiUrl(token: string, method: string): string {
  return `https://api.telegram.org/bot${token}/${method}`;
}

function sanitizeTelegramText(text: string, token: string): string {
  let cleaned = token ? text.split(token).join('[REDACTED]') : text;
  cleaned = cleaned.replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot[REDACTED]');
  return cleaned;
}

function isRetryableTransportError(err: unknown): boolean {
  const parts: string[] = [
    err instanceof Error ? `${err.name} ${err.message}` : String(err),
  ];
  if (err && typeof err === 'object' && 'cause' in err) {
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof Error) parts.push(cause.name, cause.message);
    if (cause && typeof cause === 'object' && 'code' in cause) {
      parts.push(String((cause as { code?: unknown }).code ?? ''));
    }
  }
  return /\b(fetch failed|timeout|TimeoutError|network|socket|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED)\b|UND_ERR_/i.test(
    parts.join(' ')
  );
}

function parseRetryAfterMs(
  response: Response,
  payload: TelegramApiResponse<unknown> | null,
  maxDelayMs: number
): number | null {
  const headerVal = response.headers?.get('retry-after');
  if (headerVal) {
    const secs = Number(headerVal);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(maxDelayMs, Math.round(secs * 1000));
    }
  }
  const paramSecs = payload?.parameters?.retry_after;
  if (typeof paramSecs === 'number' && Number.isFinite(paramSecs) && paramSecs > 0) {
    return Math.min(maxDelayMs, Math.round(paramSecs * 1000));
  }
  return null;
}

export async function callTelegram<T>(
  token: string,
  method: string,
  init: RequestInit,
  options: TelegramCallOptions = {}
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxRetries = options.maxRetries ?? 2;
  const baseDelayMs = options.baseDelayMs ?? 1000;
  const maxDelayMs = options.maxDelayMs ?? 15_000;
  const retryOnTransportError = options.retryOnTransportError ?? true;
  const sleep = options.sleep ?? defaultTelegramSleep;

  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const signal = init.signal ?? AbortSignal.timeout(timeoutMs);

    let response: Response;
    try {
      response = await fetch(telegramApiUrl(token, method), {
        ...init,
        signal,
      });
    } catch (err) {
      const safeMsg = sanitizeTelegramText(
        err instanceof Error ? `${err.name}: ${err.message}` : String(err),
        token
      );
      const wrapped = new Error(`Telegram ${method} transport error: ${safeMsg}`, {
        cause: err,
      });
      lastError = wrapped;

      if (attempt < maxRetries && retryOnTransportError && isRetryableTransportError(err)) {
        const waitMs = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt));
        await sleep(waitMs);
        continue;
      }
      throw wrapped;
    }

    let payload: TelegramApiResponse<T> | null = null;
    try {
      payload = (await response.json()) as TelegramApiResponse<T>;
    } catch {
      payload = null;
    }

    const status = payload?.error_code ?? response.status;
    if (!response.ok || !payload?.ok || payload.result === undefined) {
      const desc = sanitizeTelegramText(
        payload?.description ?? `HTTP ${response.status}`,
        token
      );
      const apiErr = new Error(`Telegram ${method} failed (${status}): ${desc}`);
      lastError = apiErr;

      const isRetryableHttp = status === 429 || response.status === 429 || status >= 500 || response.status >= 500;
      if (attempt < maxRetries && isRetryableHttp) {
        const retryAfterMs = parseRetryAfterMs(response, payload, maxDelayMs);
        const waitMs =
          retryAfterMs ?? Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt));
        await sleep(waitMs);
        continue;
      }
      throw apiErr;
    }

    return payload.result;
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(`Telegram ${method} failed`);
}

/**
 * Enforces the chat ID allow-list so updates from any other chat are ignored.
 */
export function isAllowedChat(
  incomingChatId: string | number | undefined,
  allowedChatId: string
): boolean {
  if (incomingChatId === undefined || incomingChatId === null) return false;
  return String(incomingChatId).trim() === allowedChatId.trim();
}

/**
 * Sends a text message (with optional inline keyboard) and returns its message_id.
 */
export async function sendMessage(
  token: string,
  chatId: string,
  text: string,
  options: SendMessageOptions = {}
): Promise<number> {
  const result = await callTelegram<{ message_id: number }>(
    token,
    'sendMessage',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: options.parseMode,
        disable_web_page_preview: options.disableWebPagePreview ?? true,
        reply_markup: options.replyMarkup,
      }),
    },
    { retryOnTransportError: false }
  );

  return result.message_id;
}

/**
 * Uploads a PDF document to Telegram and returns the message_id and Telegram file_id.
 */
export async function sendDocument(
  token: string,
  chatId: string,
  fileBuffer: Buffer,
  fileName: string,
  caption?: string
): Promise<{ messageId: number; fileId: string }> {
  const form = new FormData();
  form.append('chat_id', chatId);
  if (caption) {
    form.append('caption', caption);
  }
  const blob = new Blob([new Uint8Array(fileBuffer)], {
    type: 'application/pdf',
  });
  form.append('document', blob, fileName);

  const result = await callTelegram<{
    message_id: number;
    document?: { file_id: string };
  }>(
    token,
    'sendDocument',
    {
      method: 'POST',
      body: form,
    },
    { retryOnTransportError: false }
  );

  if (!result.document?.file_id) {
    throw new Error('Telegram sendDocument succeeded without document.file_id');
  }

  return {
    messageId: result.message_id,
    fileId: result.document.file_id,
  };
}

/**
 * Edits an existing Telegram message's text and optional inline keyboard.
 */
export async function editMessageText(
  token: string,
  chatId: string,
  messageId: number,
  text: string,
  options: SendMessageOptions = {}
): Promise<void> {
  await callTelegram(token, 'editMessageText', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: options.parseMode,
      disable_web_page_preview: options.disableWebPagePreview ?? true,
      reply_markup: options.replyMarkup,
    }),
  });
}

/**
 * Answers a Telegram callback query to stop the client's loading spinner.
 */
export async function answerCallbackQuery(
  token: string,
  callbackQueryId: string,
  text?: string
): Promise<void> {
  await callTelegram(token, 'answerCallbackQuery', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      callback_query_id: callbackQueryId,
      text,
    }),
  });
}

/**
 * Resolves a Telegram file_id into a downloadable file_path.
 */
export async function getFile(
  token: string,
  fileId: string
): Promise<{ filePath: string; fileSize?: number }> {
  const result = await callTelegram<{ file_path?: string; file_size?: number }>(
    token,
    'getFile',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_id: fileId }),
    }
  );

  if (!result.file_path) {
    throw new Error(`Telegram getFile did not return file_path for ${fileId}`);
  }

  return {
    filePath: result.file_path,
    fileSize: result.file_size,
  };
}

/**
 * Downloads a file from Telegram using the file_path returned by getFile.
 */
export async function downloadFile(
  token: string,
  filePath: string
): Promise<Buffer> {
  const url = `https://api.telegram.org/file/bot${token}/${filePath}`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Telegram file download failed (${response.status})`);
  }

  const arrayBuffer = await response.arrayBuffer();
  return Buffer.from(arrayBuffer);
}
