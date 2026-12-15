import type { Client } from '@notionhq/client';
import type {
  BlockObjectRequest,
  PageObjectResponse,
  UpdatePageParameters,
} from '@notionhq/client/build/src/api-endpoints.js';
import type { Job, JobSource, JobStatus, JobUpdatePatch } from '../types.js';

export const NOTION_TEXT_LIMIT = 1990;

/**
 * Truncates text so it never exceeds Notion's 2000-character rich-text limit.
 */
export function truncateForNotion(
  text: string,
  limit = NOTION_TEXT_LIMIT
): string {
  if (text.length <= limit) return text;
  if (limit <= 3) return text.slice(0, limit);
  return `${text.slice(0, limit - 3)}...`;
}

/**
 * Splits long text (such as a job description) into Notion-safe chunks.
 */
export function splitIntoChunks(
  text: string,
  chunkSize = NOTION_TEXT_LIMIT
): string[] {
  if (!text) return [];
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += chunkSize) {
    chunks.push(text.slice(i, i + chunkSize));
  }
  return chunks;
}

function richTextValue(content: string) {
  return [{ type: 'text' as const, text: { content: truncateForNotion(content) } }];
}

function readTitle(prop: PageObjectResponse['properties'][string] | undefined): string {
  if (!prop || prop.type !== 'title') return '';
  return prop.title.map((t) => t.plain_text).join('');
}

function readText(prop: PageObjectResponse['properties'][string] | undefined): string {
  if (!prop || prop.type !== 'rich_text') return '';
  return prop.rich_text.map((t) => t.plain_text).join('');
}

function readSelect(prop: PageObjectResponse['properties'][string] | undefined): string | null {
  if (!prop || prop.type !== 'select') return null;
  return prop.select?.name ?? null;
}

function readUrl(prop: PageObjectResponse['properties'][string] | undefined): string {
  if (!prop || prop.type !== 'url') return '';
  return prop.url ?? '';
}

function readEmail(prop: PageObjectResponse['properties'][string] | undefined): string | null {
  if (!prop || prop.type !== 'email') return null;
  return prop.email ?? null;
}

function readNumber(prop: PageObjectResponse['properties'][string] | undefined): number | null {
  if (!prop || prop.type !== 'number') return null;
  return prop.number ?? null;
}

function readDate(prop: PageObjectResponse['properties'][string] | undefined): string | null {
  if (!prop || prop.type !== 'date') return null;
  return prop.date?.start ?? null;
}

function parseLearningSkills(raw: string): string[] {
  if (!raw.trim()) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Maps a Notion page object into the internal Job model.
 */
export function mapPageToJob(page: PageObjectResponse): Job {
  const props = page.properties;
  const canonicalUrl = readUrl(props['Link']);

  return {
    id: readText(props['Job ID']),
    shortId: readText(props['Short ID']),
    canonicalUrl,
    title: readTitle(props['Job Title']),
    company: readText(props['Company']),
    location: readText(props['Location']),
    source: (readSelect(props['Source']) ?? 'adzuna') as JobSource,
    url: canonicalUrl,
    description: null,
    recruiterEmail: readEmail(props['Recruiter Email']),
    score: readNumber(props['Match Score']),
    scoreReason: readText(props['Score Reason']) || null,
    status: (readSelect(props['Status']) ?? 'New') as JobStatus,
    sendAttemptedAt: readDate(props['Send Attempted At']),
    learningUsed: parseLearningSkills(readText(props['Learning Skills Used'])),
    resumeFileId: readText(props['Resume File ID']) || null,
    resumeFileName: readText(props['Resume File Name']) || null,
    emailSubject: readText(props['Email Subject']) || null,
    emailBody: readText(props['Email Body']) || null,
    notionPageId: page.id,
    appliedDate: readDate(props['Applied Date']),
    followUpDate: readDate(props['Follow-up Date']),
    notes: readText(props['Notes']) || null,
  };
}

function buildPropertiesFromPatch(
  patch: JobUpdatePatch & Partial<Pick<Job, 'id' | 'shortId'>>
): NonNullable<UpdatePageParameters['properties']> {
  const properties: NonNullable<UpdatePageParameters['properties']> = {};

  if (patch.title !== undefined) {
    properties['Job Title'] = { title: richTextValue(patch.title) };
  }
  if (patch.company !== undefined) {
    properties['Company'] = { rich_text: richTextValue(patch.company) };
  }
  if (patch.location !== undefined) {
    properties['Location'] = { rich_text: richTextValue(patch.location) };
  }
  if (patch.source !== undefined) {
    properties['Source'] = { select: { name: patch.source } };
  }
  if (patch.canonicalUrl !== undefined || patch.url !== undefined) {
    properties['Link'] = { url: patch.canonicalUrl ?? patch.url ?? null };
  }
  if (patch.score !== undefined) {
    properties['Match Score'] = { number: patch.score };
  }
  if (patch.scoreReason !== undefined) {
    properties['Score Reason'] = {
      rich_text: patch.scoreReason ? richTextValue(patch.scoreReason) : [],
    };
  }
  if (patch.status !== undefined) {
    properties['Status'] = { select: { name: patch.status } };
  }
  if (patch.appliedDate !== undefined) {
    properties['Applied Date'] = {
      date: patch.appliedDate ? { start: patch.appliedDate } : null,
    };
  }
  if (patch.followUpDate !== undefined) {
    properties['Follow-up Date'] = {
      date: patch.followUpDate ? { start: patch.followUpDate } : null,
    };
  }
  if (patch.sendAttemptedAt !== undefined) {
    properties['Send Attempted At'] = {
      date: patch.sendAttemptedAt ? { start: patch.sendAttemptedAt } : null,
    };
  }
  if (patch.recruiterEmail !== undefined) {
    properties['Recruiter Email'] = { email: patch.recruiterEmail };
  }
  if (patch.resumeFileName !== undefined) {
    properties['Resume File Name'] = {
      rich_text: patch.resumeFileName ? richTextValue(patch.resumeFileName) : [],
    };
  }
  if (patch.resumeFileId !== undefined) {
    properties['Resume File ID'] = {
      rich_text: patch.resumeFileId ? richTextValue(patch.resumeFileId) : [],
    };
  }
  if (patch.learningUsed !== undefined) {
    const joined = patch.learningUsed.join(', ');
    properties['Learning Skills Used'] = {
      rich_text: joined ? richTextValue(joined) : [],
    };
  }
  if (patch.emailSubject !== undefined) {
    properties['Email Subject'] = {
      rich_text: patch.emailSubject ? richTextValue(patch.emailSubject) : [],
    };
  }
  if (patch.emailBody !== undefined) {
    properties['Email Body'] = {
      rich_text: patch.emailBody ? richTextValue(patch.emailBody) : [],
    };
  }
  if (patch.id !== undefined) {
    properties['Job ID'] = { rich_text: richTextValue(patch.id) };
  }
  if (patch.shortId !== undefined) {
    properties['Short ID'] = { rich_text: richTextValue(patch.shortId) };
  }
  if (patch.notes !== undefined) {
    properties['Notes'] = {
      rich_text: patch.notes ? richTextValue(patch.notes) : [],
    };
  }

  return properties;
}

/**
 * Creates a new job row in the Notion Jobs database.
 */
export async function createJob(
  client: Client,
  jobsDbId: string,
  job: Job
): Promise<Job> {
  const properties = buildPropertiesFromPatch(job);
  const response = await client.pages.create({
    parent: { database_id: jobsDbId },
    properties,
  });

  if (job.description) {
    await saveJdToPageBody(client, response.id, job.description);
  }

  return {
    ...job,
    notionPageId: response.id,
  };
}

/**
 * Updates fields on an existing Notion job row.
 */
export async function updateJob(
  client: Client,
  notionPageId: string,
  patch: JobUpdatePatch
): Promise<void> {
  const properties = buildPropertiesFromPatch(patch);
  if (Object.keys(properties).length === 0) return;

  await client.pages.update({
    page_id: notionPageId,
    properties,
  });
}

function isFullPage(item: unknown): item is PageObjectResponse {
  return (
    typeof item === 'object' &&
    item !== null &&
    'object' in item &&
    (item as { object?: string }).object === 'page' &&
    'properties' in item
  );
}

/**
 * Two-step rolling-window duplicate lookup:
 * matches canonical URL OR normalized Job ID within the last `windowDays`.
 */
export async function findDuplicateJob(
  client: Client,
  jobsDbId: string,
  canonicalUrl: string,
  jobId: string,
  windowDays = 90,
  now: Date = new Date()
): Promise<Job | null> {
  const cutoff = new Date(
    now.getTime() - windowDays * 24 * 60 * 60 * 1000
  ).toISOString();

  const orConditions = [
    ...(canonicalUrl
      ? [{ property: 'Link', url: { equals: canonicalUrl } }]
      : []),
    ...(jobId
      ? [{ property: 'Job ID', rich_text: { equals: jobId } }]
      : []),
  ];

  if (orConditions.length === 0) return null;

  const response = await client.databases.query({
    database_id: jobsDbId,
    page_size: 1,
    filter: {
      and: [
        {
          timestamp: 'created_time',
          created_time: { on_or_after: cutoff },
        },
        { or: orConditions },
      ],
    },
  });

  const match = response.results.find(isFullPage);
  return match ? mapPageToJob(match) : null;
}

/**
 * Lists all Job IDs and canonical Links created within `windowDays` across all Notion pages.
 * Used for bulk in-memory deduplication to avoid N+1 Notion queries.
 */
export async function listRecentJobKeys(
  client: Client,
  jobsDbId: string,
  windowDays = 90,
  now: Date = new Date()
): Promise<{ ids: Set<string>; urls: Set<string> }> {
  const cutoff = new Date(
    now.getTime() - windowDays * 24 * 60 * 60 * 1000
  ).toISOString();

  const ids = new Set<string>();
  const urls = new Set<string>();
  let cursor: string | undefined;

  do {
    const response = await client.databases.query({
      database_id: jobsDbId,
      page_size: 100,
      start_cursor: cursor,
      filter: {
        timestamp: 'created_time',
        created_time: { on_or_after: cutoff },
      },
    });

    for (const page of response.results) {
      if (!isFullPage(page)) continue;
      const jobId = readText(page.properties['Job ID']).trim();
      const link = readUrl(page.properties['Link']).trim();
      if (jobId) ids.add(jobId);
      if (link) urls.add(link);
    }

    cursor = response.has_more ? (response.next_cursor ?? undefined) : undefined;
  } while (cursor);

  return { ids, urls };
}

/**
 * Looks up a job by its compact Telegram callback Short ID.
 */
export async function findByShortId(
  client: Client,
  jobsDbId: string,
  shortId: string
): Promise<Job | null> {
  const response = await client.databases.query({
    database_id: jobsDbId,
    page_size: 1,
    filter: {
      property: 'Short ID',
      rich_text: { equals: shortId },
    },
  });

  const match = response.results.find(isFullPage);
  return match ? mapPageToJob(match) : null;
}

/**
 * Lists all jobs matching a given Status across paginated Notion results.
 */
export async function listByStatus(
  client: Client,
  jobsDbId: string,
  status: JobStatus
): Promise<Job[]> {
  const jobs: Job[] = [];
  let cursor: string | undefined;

  do {
    const response = await client.databases.query({
      database_id: jobsDbId,
      start_cursor: cursor,
      filter: {
        property: 'Status',
        select: { equals: status },
      },
    });

    for (const page of response.results) {
      if (isFullPage(page)) {
        jobs.push(mapPageToJob(page));
      }
    }

    cursor = response.has_more ? (response.next_cursor ?? undefined) : undefined;
  } while (cursor);

  return jobs;
}

/**
 * Stores a job description in the Notion page body, split into <2000-char blocks.
 */
export async function saveJdToPageBody(
  client: Client,
  notionPageId: string,
  jdText: string
): Promise<void> {
  const chunks = splitIntoChunks(jdText);
  if (chunks.length === 0) return;

  const children: BlockObjectRequest[] = chunks.map((chunk) => ({
    object: 'block',
    type: 'paragraph',
    paragraph: {
      rich_text: [{ type: 'text', text: { content: chunk } }],
    },
  }));

  for (let i = 0; i < children.length; i += 100) {
    await client.blocks.children.append({
      block_id: notionPageId,
      children: children.slice(i, i + 100),
    });
  }
}

/**
 * Reads and reconstructs the job description stored in a Notion page body.
 */
export async function readJdFromPageBody(
  client: Client,
  notionPageId: string
): Promise<string> {
  const parts: string[] = [];
  let cursor: string | undefined;

  do {
    const response = await client.blocks.children.list({
      block_id: notionPageId,
      start_cursor: cursor,
    });

    for (const block of response.results) {
      if ('type' in block && block.type === 'paragraph') {
        parts.push(block.paragraph.rich_text.map((t) => t.plain_text).join(''));
      }
    }

    cursor = response.has_more ? (response.next_cursor ?? undefined) : undefined;
  } while (cursor);

  return parts.join('');
}

/**
 * Archives a Notion page (used to clean up test rows).
 */
export async function archiveJob(
  client: Client,
  notionPageId: string
): Promise<void> {
  await client.pages.update({
    page_id: notionPageId,
    archived: true,
  });
}
