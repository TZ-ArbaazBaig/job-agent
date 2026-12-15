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
}

function telegramApiUrl(token: string, method: string): string {
  return `https://api.telegram.org/bot${token}/${method}`;
}

async function callTelegram<T>(
  token: string,
  method: string,
  init: RequestInit
): Promise<T> {
  const response = await fetch(telegramApiUrl(token, method), init);
  const payload = (await response.json()) as TelegramApiResponse<T>;

  if (!response.ok || !payload.ok || payload.result === undefined) {
    throw new Error(
      `Telegram ${method} failed (${payload.error_code ?? response.status}): ${payload.description ?? 'Unknown error'}`
    );
  }

  return payload.result;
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
    }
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
  }>(token, 'sendDocument', {
    method: 'POST',
    body: form,
  });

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
