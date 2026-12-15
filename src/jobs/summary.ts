import type { Client } from '@notionhq/client';
import { listByStatus } from '../notion/jobsRepo.js';
import { getState, setState } from '../notion/stateRepo.js';
import { sendMessage } from '../telegram/bot.js';

export interface SummaryDeps {
  notion: Client;
  jobsDbId: string;
  stateDbId: string;
  telegramToken: string;
  telegramChatId: string;
  timezone?: string;
  now?: Date;
}

/**
 * Returns YYYY-MM-DD and 24-hour clock hour in the configured timezone.
 */
export function getLocalDateAndHour(
  now: Date,
  timezone = 'Asia/Kolkata'
): { dateIso: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(now);

  const get = (type: string) =>
    parts.find((p) => p.type === type)?.value ?? '00';

  const dateIso = `${get('year')}-${get('month')}-${get('day')}`;
  const hour = Number(get('hour')) % 24;
  return { dateIso, hour };
}

/**
 * Sends a daily summary to Telegram once per day (first run at or after 06:00 local time).
 */
export async function sendDailySummaryIfDue(
  deps: SummaryDeps
): Promise<boolean> {
  const now = deps.now ?? new Date();
  const timezone = deps.timezone ?? 'Asia/Kolkata';
  const { dateIso, hour } = getLocalDateAndHour(now, timezone);

  if (hour < 6) return false;

  const lastDate = await getState(
    deps.notion,
    deps.stateDbId,
    'last_summary_date'
  );
  if (lastDate === dateIso) return false;

  const yesterdayIso = new Date(now.getTime() - 86_400_000)
    .toISOString()
    .slice(0, 10);

  const newJobs = await listByStatus(deps.notion, deps.jobsDbId, 'New');
  const notifiedJobs = await listByStatus(deps.notion, deps.jobsDbId, 'Notified');
  const appliedEmail = await listByStatus(deps.notion, deps.jobsDbId, 'Applied (Email)');
  const appliedPortal = await listByStatus(deps.notion, deps.jobsDbId, 'Applied (Portal)');
  const replied = await listByStatus(deps.notion, deps.jobsDbId, 'Replied');
  const interviews = await listByStatus(deps.notion, deps.jobsDbId, 'Interview');

  const allApplied = [...appliedEmail, ...appliedPortal];
  const appliedYesterday = allApplied.filter(
    (j) => j.appliedDate === yesterdayIso
  ).length;
  const followUpsDue = allApplied.filter(
    (j) => j.followUpDate === dateIso
  ).length;

  const message = [
    `Daily Job Summary (${dateIso})`,
    `- New / queued: ${newJobs.length}`,
    `- Waiting for your action: ${notifiedJobs.length}`,
    `- Applied yesterday: ${appliedYesterday}`,
    `- Replies: ${replied.length}`,
    `- Interviews: ${interviews.length}`,
    `- Follow-ups due today: ${followUpsDue}`,
  ].join('\n');

  await sendMessage(deps.telegramToken, deps.telegramChatId, message);
  await setState(deps.notion, deps.stateDbId, 'last_summary_date', dateIso);
  return true;
}
