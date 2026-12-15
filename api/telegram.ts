import type { VercelRequest, VercelResponse } from '@vercel/node';
import { loadConfig } from '../src/config.js';
import { acquireLock } from '../src/locks/redisLock.js';
import { createNotionClient } from '../src/notion/client.js';
import { isAllowedChat } from '../src/telegram/bot.js';
import {
  handleTelegramUpdate,
  type TelegramUpdate,
} from '../src/telegram/handlers.js';

export const config = {
  maxDuration: 60,
};

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  let cfg;
  try {
    cfg = loadConfig('webhook');
  } catch (err) {
    console.error('[webhook] loadConfig("webhook") failed:', {
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    res.status(500).json({ error: 'Server configuration error' });
    return;
  }

  const secretHeader = req.headers['x-telegram-bot-api-secret-token'];
  const incomingSecret = Array.isArray(secretHeader)
    ? secretHeader[0]
    : secretHeader;

  if (!incomingSecret || incomingSecret !== cfg.TELEGRAM_WEBHOOK_SECRET) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const update = (req.body ?? {}) as TelegramUpdate;
  const chatId =
    update.callback_query?.message?.chat?.id ?? update.message?.chat?.id;

  if (!isAllowedChat(chatId, cfg.TELEGRAM_CHAT_ID!)) {
    res.status(200).json({ ok: true, ignored: true });
    return;
  }

  try {
    if (typeof update.update_id === 'number') {
      const acquired = await acquireLock(
        `tg:update:${update.update_id}`,
        300,
        {
          url: cfg.UPSTASH_REDIS_REST_URL,
          token: cfg.UPSTASH_REDIS_REST_TOKEN,
        }
      );
      if (!acquired) {
        res.status(200).json({ ok: true, duplicate: true });
        return;
      }
    }

    const notion = createNotionClient(cfg.NOTION_TOKEN);

    await handleTelegramUpdate(update, {
      notion,
      jobsDbId: cfg.NOTION_JOBS_DB_ID,
      stateDbId: cfg.NOTION_STATE_DB_ID,
      telegramToken: cfg.TELEGRAM_BOT_TOKEN!,
      telegramChatId: cfg.TELEGRAM_CHAT_ID!,
      googleClientId: cfg.GOOGLE_CLIENT_ID ?? '',
      googleClientSecret: cfg.GOOGLE_CLIENT_SECRET ?? '',
      googleRefreshToken: cfg.GOOGLE_REFRESH_TOKEN ?? '',
      githubDispatchToken: (cfg.DISPATCH_TOKEN ?? cfg.GITHUB_DISPATCH_TOKEN)!,
      githubRepo: (cfg.REPO ?? cfg.GITHUB_REPO)!,
      dailySendCap: cfg.DAILY_SEND_CAP,
      dryRun: cfg.DRY_RUN,
      redis: {
        url: cfg.UPSTASH_REDIS_REST_URL,
        token: cfg.UPSTASH_REDIS_REST_TOKEN,
      },
    });
  } catch (err) {
    console.error('[webhook] Handler error:', {
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
  }

  res.status(200).json({ ok: true });
}
