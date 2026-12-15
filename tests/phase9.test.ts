import { describe, expect, it, vi } from 'vitest';
import type { Client } from '@notionhq/client';
import {
  importBackfillEntries,
  parseApplicationsCsv,
  parseConfirmationEmail,
} from '../src/jobs/backfill.js';

describe('Phase 9: backfill and CSV import', () => {
  it('parses confirmation email subjects and returns null on unparsed emails', () => {
    const parsed = parseConfirmationEmail(
      'Thank you for applying to Full Stack Developer at Acme Corp',
      'Your application was submitted.',
      '2026-12-10T10:00:00Z'
    );
    expect(parsed).toMatchObject({
      title: 'Full Stack Developer',
      company: 'Acme Corp',
      appliedDate: '2026-12-10',
      status: 'Applied (Portal)',
    });

    const unparsed = parseConfirmationEmail(
      'Weekly Newsletter',
      'Top tech articles this week'
    );
    expect(unparsed).toBeNull();
  });

  it('parses CSV with quoted fields', () => {
    const csv = [
      'title,company,location,link,date,status',
      '"Senior Developer, Full Stack",Acme Labs,Chennai,https://example.com/1,2026-12-01,Applied (Portal)',
    ].join('\n');

    const rows = parseApplicationsCsv(csv);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      title: 'Senior Developer, Full Stack',
      company: 'Acme Labs',
      location: 'Chennai',
      appliedDate: '2026-12-01',
    });
  });

  it('deduplicates against Notion so running twice changes nothing', async () => {
    const existingIds = new Set<string>();

    const query = vi.fn().mockImplementation(async (args: { filter: { and: Array<{ or?: Array<{ property: string; rich_text?: { equals: string } }> }> } }) => {
      const orConds = args.filter.and[1]?.or ?? [];
      const jobIdCond = orConds.find((c) => c.property === 'Job ID');
      const idVal = jobIdCond?.rich_text?.equals ?? '';
      if (existingIds.has(idVal)) {
        return {
          results: [
            {
              object: 'page',
              id: 'existing-1',
              properties: {
                'Job Title': { type: 'title', title: [{ plain_text: 'Flutter Dev' }] },
                Company: { type: 'rich_text', rich_text: [{ plain_text: 'AppCo' }] },
                Location: { type: 'rich_text', rich_text: [{ plain_text: 'Chennai' }] },
                Source: { type: 'select', select: { name: 'linkedin' } },
                Link: { type: 'url', url: '' },
                'Match Score': { type: 'number', number: null },
                'Score Reason': { type: 'rich_text', rich_text: [] },
                Status: { type: 'select', select: { name: 'Applied (Portal)' } },
                'Applied Date': { type: 'date', date: { start: '2026-12-01' } },
                'Follow-up Date': { type: 'date', date: null },
                'Send Attempted At': { type: 'date', date: null },
                'Recruiter Email': { type: 'email', email: null },
                'Resume File Name': { type: 'rich_text', rich_text: [] },
                'Resume File ID': { type: 'rich_text', rich_text: [] },
                'Learning Skills Used': { type: 'rich_text', rich_text: [] },
                'Email Subject': { type: 'rich_text', rich_text: [] },
                'Email Body': { type: 'rich_text', rich_text: [] },
                'Job ID': { type: 'rich_text', rich_text: [{ plain_text: idVal }] },
                'Short ID': { type: 'rich_text', rich_text: [{ plain_text: idVal.slice(0, 12) }] },
                Notes: { type: 'rich_text', rich_text: [] },
              },
            },
          ],
        };
      }
      return { results: [] };
    });

    const create = vi.fn().mockImplementation(async (args: { properties: { 'Job ID': { rich_text: Array<{ text: { content: string } }> } } }) => {
      const id = args.properties['Job ID'].rich_text[0].text.content;
      existingIds.add(id);
      return { id: 'new-page' };
    });

    const notion = { databases: { query }, pages: { create } } as unknown as Client;
    const entries = [
      {
        title: 'Flutter Dev',
        company: 'AppCo',
        location: 'Chennai',
        url: 'https://example.com/1',
        appliedDate: '2026-12-01',
        status: 'Applied (Portal)' as const,
        source: 'linkedin' as const,
      },
    ];

    const first = await importBackfillEntries(entries, notion, 'jobs-db', 90);
    expect(first).toEqual({ imported: 1, skippedDuplicates: 0 });

    const second = await importBackfillEntries(entries, notion, 'jobs-db', 90);
    expect(second).toEqual({ imported: 0, skippedDuplicates: 1 });
  });
});
