import { Client } from '@notionhq/client';

/**
 * Creates a Notion SDK client using the provided integration token.
 */
export function createNotionClient(token: string): Client {
  return new Client({ auth: token });
}
