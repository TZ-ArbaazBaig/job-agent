import { describe, expect, it, vi } from 'vitest';
import type { Client } from '@notionhq/client';
import type { MasterProfile } from '../src/ai/tailor.js';
import { runScheduledPipeline } from '../src/index.js';
import type { SearchConfig } from '../src/sources/adzuna.js';

const dummyProfile: MasterProfile = {
  name: 'Arbaaz',
  contact: { email: 'a@b.c', phone: '123', location: 'Chennai', links: [] },
  summaries: [{ id: 's1', text: 'Summary' }],
  skills: { core: ['React.js'], learning: [] },
  experience: [],
  projects: [],
  education: [],
};

const dummySearchConfig: SearchConfig = {
  keywords: ['React'],
  locations: ['Chennai'],
  adzunaCountries: ['in'],
  excludedTitleWords: [],
  scamPhrases: [],
  freeEmailDomains: [],
  maxJobsPerRun: 40,
};

describe('Phase 10: scheduled pipeline orchestration', () => {
  it('runs all 6 steps in exact order and continues safely when one step fails', async () => {
    const order: string[] = [];
    const notifyError = vi.fn().mockResolvedValue(undefined);

    const result = await runScheduledPipeline({
      notion: {} as Client,
      jobsDbId: 'jobs-db',
      stateDbId: 'state-db',
      telegramToken: 'tok',
      telegramChatId: '123',
      gmailAuth: { clientId: 'c', clientSecret: 's', refreshToken: 'r' },
      geminiCaller: vi.fn(),
      profile: dummyProfile,
      template: '',
      searchConfig: dummySearchConfig,
      sources: [],
      minScore: 70,
      maxLearningSkills: 3,
      maxTailorPerRun: 8,
      dedupeWindowDays: 90,
      timezone: 'Asia/Kolkata',
      reconcileStep: async () => {
        order.push('1-reconcile');
        return { promoted: 0, reset: 0 };
      },
      fetchStep: async () => {
        order.push('2-fetch');
        throw new Error('Network blip');
      },
      scoreStep: async () => {
        order.push('3-score');
        return { passed: [], skipped: [], failedBatches: 0, cappedDropped: 0 };
      },
      notifyStep: async () => {
        order.push('4-notify');
        return { notified: 0, tailored: 0, tailorOnly: 0 };
      },
      repliesStep: async () => {
        order.push('5-replies');
        return { replies: 0, noResponse: 0, followUps: 0 };
      },
      summaryStep: async () => {
        order.push('6-summary');
        return true;
      },
      notifyError,
    });

    expect(order).toEqual([
      '1-reconcile',
      '2-fetch',
      '3-score',
      '4-notify',
      '5-replies',
      '6-summary',
    ]);
    expect(notifyError).toHaveBeenCalledTimes(1);
    expect(notifyError).toHaveBeenCalledWith('fetch', 'Network blip');
    expect(result.failedSteps).toEqual(['fetch']);
  });
});
