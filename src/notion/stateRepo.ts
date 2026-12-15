import type { Client } from '@notionhq/client';
import type { PageObjectResponse } from '@notionhq/client/build/src/api-endpoints.js';
import { truncateForNotion } from './jobsRepo.js';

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
 * Reads a state value by Key from the Notion State database.
 */
export async function getState(
  client: Client,
  stateDbId: string,
  key: string
): Promise<string | null> {
  const response = await client.databases.query({
    database_id: stateDbId,
    page_size: 1,
    filter: {
      property: 'Key',
      title: { equals: key },
    },
  });

  const page = response.results.find(isFullPage);
  if (!page) return null;

  const valueProp = page.properties['Value'];
  if (!valueProp || valueProp.type !== 'rich_text') return null;

  return valueProp.rich_text.map((t) => t.plain_text).join('');
}

/**
 * Upserts a state Key/Value pair in the Notion State database.
 */
export async function setState(
  client: Client,
  stateDbId: string,
  key: string,
  value: string
): Promise<void> {
  const safeValue = truncateForNotion(value);
  const existing = await client.databases.query({
    database_id: stateDbId,
    page_size: 1,
    filter: {
      property: 'Key',
      title: { equals: key },
    },
  });

  const page = existing.results.find(isFullPage);

  const valueProp = safeValue
    ? [{ type: 'text' as const, text: { content: safeValue } }]
    : [];

  if (page) {
    await client.pages.update({
      page_id: page.id,
      properties: {
        Value: { rich_text: valueProp },
      },
    });
    return;
  }

  await client.pages.create({
    parent: { database_id: stateDbId },
    properties: {
      Key: { title: [{ type: 'text', text: { content: truncateForNotion(key) } }] },
      Value: { rich_text: valueProp },
    },
  });
}
