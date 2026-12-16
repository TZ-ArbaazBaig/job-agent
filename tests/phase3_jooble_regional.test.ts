import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import type { SearchConfig } from '../src/sources/adzuna.js';
import { fetchJoobleJobs, resolveJoobleRegion } from '../src/sources/jooble.js';

const baseConfig: SearchConfig = {
  keywords: ['Software Engineer'],
  locations: ['Chennai', 'Dubai', 'Remote'],
  adzunaCountries: ['in', 'ae'],
  excludedTitleWords: ['intern'],
  scamPhrases: ['registration fee'],
  freeEmailDomains: ['gmail.com'],
  maxJobsPerRun: 40,
};

function makeJoobleResponse(title: string, company: string, location: string, link: string) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      jobs: [{ title, company, location, link, snippet: 'Build TypeScript services' }],
    }),
  };
}

describe('Jooble regional API routing', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('resolves India, UAE, Remote, and unknown locations accurately', () => {
    for (const loc of ['Chennai', 'India', 'Bengaluru', 'Bangalore', 'Hyderabad', 'Mumbai', 'Pune', 'Delhi']) {
      expect(resolveJoobleRegion(loc)).toEqual({
        region: 'in',
        host: 'in.jooble.org',
        envVar: 'JOOBLE_IN_API_KEY',
      });
    }

    for (const loc of ['Dubai', 'UAE', 'Abu Dhabi', 'Sharjah']) {
      expect(resolveJoobleRegion(loc)).toEqual({
        region: 'ae',
        host: 'ae.jooble.org',
        envVar: 'JOOBLE_AE_API_KEY',
      });
    }

    expect(resolveJoobleRegion('Remote')).toEqual({
      region: 'remote',
      host: 'jooble.org',
      envVar: 'JOOBLE_API_KEY',
    });

    expect(resolveJoobleRegion('London')).toBeNull();
    expect(resolveJoobleRegion('New York')).toBeNull();
  });

  it('routes Chennai -> in.jooble.org, Dubai -> ae.jooble.org, and Remote -> jooble.org', async () => {
    const calledUrls: string[] = [];
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      calledUrls.push(url);
      if (url.startsWith('https://in.jooble.org/api/')) {
        return makeJoobleResponse('Backend Engineer', 'ChennaiCorp', 'Chennai', 'https://in.jooble.org/job/1');
      }
      if (url.startsWith('https://ae.jooble.org/api/')) {
        return makeJoobleResponse('Full Stack Engineer', 'DubaiTech', 'Dubai', 'https://ae.jooble.org/job/2');
      }
      return makeJoobleResponse('Remote Engineer', 'GlobalCo', 'Remote', 'https://jooble.org/job/3');
    });
    vi.stubGlobal('fetch', fetchMock);

    const jobs = await fetchJoobleJobs(
      { inKey: 'in-secret', aeKey: 'ae-secret', defaultKey: 'us-secret' },
      baseConfig
    );

    expect(calledUrls).toEqual([
      'https://in.jooble.org/api/in-secret',
      'https://ae.jooble.org/api/ae-secret',
      'https://jooble.org/api/us-secret',
    ]);
    expect(jobs).toHaveLength(3);
    expect(jobs.map((j) => j.location)).toEqual(['Chennai', 'Dubai', 'Remote']);
  });

  it('never falls back to global jooble.org for Chennai or Dubai when regional keys are missing', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const fetchMock = vi.fn().mockResolvedValue(
      makeJoobleResponse('Remote Engineer', 'GlobalCo', 'Remote', 'https://jooble.org/job/3')
    );
    vi.stubGlobal('fetch', fetchMock);

    // Missing India key: Chennai must NOT call jooble.org
    const withoutIn = await fetchJoobleJobs(
      { aeKey: 'ae-secret', defaultKey: 'us-secret' },
      baseConfig
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      'https://ae.jooble.org/api/ae-secret',
      'https://jooble.org/api/us-secret',
    ]);
    expect(withoutIn).toHaveLength(2);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('JOOBLE_IN_API_KEY')
    );

    fetchMock.mockClear();
    logSpy.mockClear();

    // Missing UAE key: Dubai must NOT call jooble.org
    const withoutAe = await fetchJoobleJobs(
      { inKey: 'in-secret', defaultKey: 'us-secret' },
      baseConfig
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      'https://in.jooble.org/api/in-secret',
      'https://jooble.org/api/us-secret',
    ]);
    expect(withoutAe).toHaveLength(2);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('JOOBLE_AE_API_KEY')
    );
  });

  it('returns [] with zero HTTP requests when all keys are missing', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const jobs = await fetchJoobleJobs({}, baseConfig);
    expect(jobs).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('preserves India results on UAE HTTP 500 and isolates HTTP 429 errors', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.startsWith('https://in.jooble.org/api/')) {
        return makeJoobleResponse('India Dev', 'InCo', 'Chennai', 'https://in.jooble.org/job/10');
      }
      if (url.startsWith('https://ae.jooble.org/api/')) {
        return { ok: false, status: 500, json: async () => ({}) };
      }
      return { ok: false, status: 429, json: async () => ({}) };
    });
    vi.stubGlobal('fetch', fetchMock);

    const jobs = await fetchJoobleJobs(
      { inKey: 'in-secret', aeKey: 'ae-secret', defaultKey: 'us-secret' },
      baseConfig
    );

    expect(jobs).toHaveLength(1);
    expect(jobs[0].title).toBe('India Dev');
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('ae.jooble.org API error (500)'));
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('jooble.org API error (429)'));
  });

  it('skips unknown locations without fallback', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const jobs = await fetchJoobleJobs(
      { inKey: 'in-secret', aeKey: 'ae-secret', defaultKey: 'us-secret' },
      { ...baseConfig, locations: ['Berlin', 'Tokyo'] }
    );

    expect(jobs).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(2);
  });

  it('passes a 15-second AbortSignal timeout on requests', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = vi.fn().mockResolvedValue(
      makeJoobleResponse('India Dev', 'InCo', 'Chennai', 'https://in.jooble.org/job/10')
    );
    vi.stubGlobal('fetch', fetchMock);

    await fetchJoobleJobs(
      { inKey: 'in-secret' },
      { ...baseConfig, locations: ['Chennai'] }
    );

    expect(timeoutSpy).toHaveBeenCalledWith(15_000);
    const fetchInit = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(fetchInit.signal).toBeInstanceOf(AbortSignal);
  });

  it('supports backward-compatible string API key for Remote and optional config keys', () => {
    const cfg = loadConfig('phase1', {
      NOTION_TOKEN: 'n',
      NOTION_JOBS_DB_ID: 'j',
      NOTION_STATE_DB_ID: 's',
      JOOBLE_IN_API_KEY: 'in-key',
      JOOBLE_AE_API_KEY: 'ae-key',
    });
    expect(cfg.JOOBLE_IN_API_KEY).toBe('in-key');
    expect(cfg.JOOBLE_AE_API_KEY).toBe('ae-key');
  });

  it('backward-compatible string key fetches Remote without routing Chennai to global', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const fetchMock = vi.fn().mockResolvedValue(
      makeJoobleResponse('Remote Dev', 'RemoteCo', 'Remote', 'https://jooble.org/job/99')
    );
    vi.stubGlobal('fetch', fetchMock);

    const jobs = await fetchJoobleJobs('us-secret', baseConfig);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://jooble.org/api/us-secret');
    expect(jobs).toHaveLength(1);
  });

  it('handles malformed JSON, null payloads, and non-array jobs without crashing', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const fetchMock = vi
      .fn()
      // 1st query: malformed JSON
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('Unexpected token < in JSON');
        },
      })
      // 2nd query: null response
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => null,
      })
      // 3rd query: { jobs: "invalid" } + valid 4th query
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ jobs: 'invalid' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          jobs: [
            null,
            { title: 123, link: 'https://in.jooble.org/bad' },
            { title: '   ', link: 'https://in.jooble.org/empty' },
            {
              title: 'Valid Engineer',
              company: 'SafeCo',
              location: 'Chennai',
              link: 'https://in.jooble.org/job/77',
            },
          ],
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const jobs = await fetchJoobleJobs(
      { inKey: 'in-secret', aeKey: 'ae-secret', defaultKey: 'us-secret' },
      {
        ...baseConfig,
        keywords: ['React Developer', 'Node.js Developer'],
        locations: ['Chennai', 'Dubai'],
      }
    );

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].title).toBe('Valid Engineer');
  });

  it('survives fetch timeout rejections, runs subsequent queries, and redacts API keys in logs', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const inSecret = 'super-secret-in-key-123';
    const aeSecret = 'super-secret-ae-key-456';
    const usSecret = 'super-secret-us-key-789';

    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.startsWith('https://in.jooble.org/api/')) {
        return makeJoobleResponse('India Dev', 'InCo', 'Chennai', 'https://in.jooble.org/job/1');
      }
      if (url.startsWith('https://ae.jooble.org/api/')) {
        throw new DOMException(
          `Request timed out for https://ae.jooble.org/api/${aeSecret}`,
          'TimeoutError'
        );
      }
      return makeJoobleResponse('Remote Dev', 'GlobalCo', 'Remote', 'https://jooble.org/job/2');
    });
    vi.stubGlobal('fetch', fetchMock);

    const jobs = await fetchJoobleJobs(
      { inKey: inSecret, aeKey: aeSecret, defaultKey: usSecret },
      baseConfig
    );

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(jobs).toHaveLength(2);
    expect(jobs.map((j) => j.title)).toEqual(['India Dev', 'Remote Dev']);

    const loggedText = errSpy.mock.calls.flat().join('\n');
    expect(loggedText).toContain('TimeoutError');
    expect(loggedText).toContain('[REDACTED]');
    expect(loggedText).not.toContain(inSecret);
    expect(loggedText).not.toContain(aeSecret);
    expect(loggedText).not.toContain(usSecret);
  });
});
