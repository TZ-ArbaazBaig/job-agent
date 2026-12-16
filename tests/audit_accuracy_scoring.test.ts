import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@notionhq/client';
import {
  computeVerifiedExperienceYears,
  generateEmailDraft,
} from '../src/ai/emailDraft.js';
import {
  applyExperienceCalibration,
  buildBatchPrompt,
  extractExperienceRequirement,
  isIncompleteDescription,
  scoreAndSaveJobs,
  type CompactProfile,
} from '../src/ai/score.js';
import type { MasterProfile } from '../src/ai/tailor.js';
import { renderResumeTex } from '../src/resume/render.js';
import { validateTailorPlan } from '../src/resume/validate.js';
import type { SearchConfig } from '../src/sources/adzuna.js';
import { cleanJoobleSnippet, fetchJoobleJobs } from '../src/sources/jooble.js';
import { normalizeJob } from '../src/sources/normalize.js';
import type { Job } from '../src/types.js';

const masterProfile = JSON.parse(
  fs.readFileSync(
    path.resolve(process.cwd(), 'data/master_profile.json'),
    'utf8'
  )
) as MasterProfile;

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 'a'.repeat(40),
    shortId: 'a'.repeat(12),
    canonicalUrl: 'https://example.com/job/1',
    title: 'Front-End Software Engineer',
    company: 'TVS Next',
    location: 'Chennai',
    source: 'jooble',
    url: 'https://example.com/job/1',
    description:
      'We are looking for a Front-End Software Engineer with React and TypeScript skills. Minimum 5+ years of experience required.',
    recruiterEmail: 'hr@example.test',
    score: 80,
    scoreReason: 'React fit',
    status: 'New',
    sendAttemptedAt: null,
    learningUsed: [],
    resumeFileId: null,
    resumeFileName: null,
    emailSubject: null,
    emailBody: null,
    notionPageId: 'page-1',
    ...overrides,
  };
}

describe('Resume and email factual accuracy', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps Java in learning skills (not core) and computes ~1.5 years verified experience', () => {
    expect(masterProfile.skills.core).not.toContain('Java');
    expect(masterProfile.skills.learning.map((l) => l.name)).toContain('Java');

    const years = computeVerifiedExperienceYears(
      masterProfile,
      new Date('2026-12-16T00:00:00Z')
    );
    expect(years).toBeGreaterThanOrEqual(1);
    expect(years).toBeLessThanOrEqual(2);
  });

  it('rejects fabricated 5-year claims and learning-skill production claims in emails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const fiveYearsCaller = vi.fn().mockResolvedValue(
      JSON.stringify({
        subject: 'Application for Front-End Software Engineer - Arbaaz Baig A',
        body: 'Hi Team, I bring over five years of experience building enterprise apps at TVS Next. My resume is attached.',
      })
    );

    const draft1 = await generateEmailDraft(
      fiveYearsCaller,
      makeJob(),
      masterProfile,
      { maxRetries: 1, baseDelayMs: 1, sleep: async () => {} }
    );
    expect(draft1.body.toLowerCase()).not.toContain('five years');
    expect(draft1.body).not.toContain('Java');

    const javaCaller = vi.fn().mockResolvedValue(
      JSON.stringify({
        subject: 'Application for Java Backend Engineer',
        body: 'Hi Team, I have strong professional Java backend experience building microservices. Resume attached.',
      })
    );

    const draft2 = await generateEmailDraft(
      javaCaller,
      makeJob({ title: 'Java Backend Engineer' }),
      masterProfile,
      { maxRetries: 1, baseDelayMs: 1, sleep: async () => {} }
    );
    expect(draft2.body.toLowerCase()).not.toContain('java backend experience');
    expect(draft2.body).toContain('React.js, TypeScript, Flutter');
  });

  it('produces a conservative fallback email without calling Gemini when JD is missing', async () => {
    const caller = vi.fn();
    const draft = await generateEmailDraft(
      caller,
      makeJob({ description: null }),
      masterProfile
    );

    expect(caller).not.toHaveBeenCalled();
    expect(draft.body).toContain('Front-End Software Engineer');
    expect(draft.body).toContain('TVS Next');
    expect(draft.body.toLowerCase()).not.toContain('years');
    expect(draft.body).not.toContain('Java');
  });

  it('blocks years-of-experience claims, new metrics, and learning skills in resume bullets', () => {
    const firstBullet = masterProfile.experience[0].bullets[0];
    const res = validateTailorPlan(
      {
        summaryId: masterProfile.summaries[0].id,
        coreSkillsOrder: ['React.js', 'TypeScript'],
        learningSkills: ['Java'],
        bullets: [
          {
            id: firstBullet.id,
            text: 'Developed enterprise Java applications with 5 years of experience and 40% faster APIs',
          },
        ],
        projectIds: [],
        keywordsMatched: [],
      },
      masterProfile,
      3,
      'tailor'
    );

    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes('digit sequence'))).toBe(true);
    expect(res.errors.some((e) => e.includes('years-of-experience'))).toBe(true);
    expect(res.errors.some((e) => e.includes('learning skill "Java"'))).toBe(true);
  });
});

describe('Experience-aware job scoring', () => {
  const searchConfig: SearchConfig = {
    keywords: ['Software Engineer'],
    locations: ['Chennai', 'Remote'],
    adzunaCountries: ['in'],
    excludedTitleWords: ['intern'],
    scamPhrases: ['registration fee'],
    freeEmailDomains: ['gmail.com'],
    maxJobsPerRun: 40,
  };

  const compactProfile: CompactProfile = {
    name: 'Arbaaz',
    location: 'Chennai',
    experienceYears: 1.5,
    coreSkills: ['React.js', 'TypeScript', 'Node.js', 'MongoDB'],
    learningSkills: ['Java', 'Redis'],
    summary: 'Software Engineer with ~1.5 years of experience.',
  };

  it('heavily penalizes mandatory 5+ years requirement for a ~1.5 year candidate', () => {
    const req = extractExperienceRequirement(
      'Front-End Software Engineer. Required: 5+ years of experience in React.'
    );
    expect(req.minYears).toBe(5);
    expect(req.isMandatory).toBe(true);

    const cal = applyExperienceCalibration(
      75,
      'Front-End Software Engineer. Required: 5+ years of experience in React.',
      1.5
    );
    expect(cal.eligibilityMismatch).toBe(true);
    expect(cal.adjustedScore).toBeLessThanOrEqual(55);
  });

  it('does not treat preferred experience the same as mandatory and ignores missing experience', () => {
    const preferred = applyExperienceCalibration(
      78,
      'React Developer. 5+ years of experience preferred (nice to have).',
      1.5
    );
    expect(preferred.eligibilityMismatch).toBe(false);
    expect(preferred.adjustedScore).toBeGreaterThanOrEqual(70);

    const missing = applyExperienceCalibration(
      80,
      'Full Stack Developer working with React, Node.js, and MongoDB.',
      1.5
    );
    expect(missing.eligibilityMismatch).toBe(false);
    expect(missing.penalty).toBe(0);
    expect(missing.adjustedScore).toBe(80);
  });

  it('skips a 5+ year mandatory job in scoreAndSaveJobs even if Gemini scores it 75', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const tvsJob = normalizeJob({
      title: 'Front-End Software Engineer',
      company: 'TVS Next',
      location: 'Chennai',
      source: 'jooble',
      url: 'https://in.jooble.org/jdp/12345',
      description: 'React + TypeScript role. 5+ years of experience required.',
    });

    const mockNotion = {
      pages: {
        create: vi.fn().mockResolvedValue({ id: 'notion-page-1' }),
      },
      blocks: {
        children: {
          append: vi.fn().mockResolvedValue({}),
        },
      },
    } as unknown as Client;

    const caller = vi.fn().mockResolvedValue(
      JSON.stringify([
        {
          id: tvsJob.id,
          score: 75,
          reason: 'Strong React and TypeScript skill match.',
          missingSkills: [],
        },
      ])
    );

    const summary = await scoreAndSaveJobs(
      [tvsJob],
      compactProfile,
      searchConfig,
      caller,
      mockNotion,
      'jobs-db',
      {
        minScore: 70,
        geminiOptions: { maxRetries: 1, baseDelayMs: 1, sleep: async () => {} },
      }
    );

    expect(summary.passed).toHaveLength(0);
    expect(summary.skipped).toHaveLength(1);
    expect(summary.skipped[0].score).toBeLessThanOrEqual(55);
    expect(summary.skipped[0].scoreReason).toContain('Mandatory 5+ yrs');
  });
});

describe('Jooble regional diagnostic logging', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('logs source, region, host, keyConfigured, and job count without exposing API keys', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const inSecret = 'secret-in-key-xyz';
    const usSecret = 'secret-us-key-abc';

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          jobs: [
            {
              title: 'Software Engineer',
              company: 'InCo',
              location: 'Chennai',
              link: 'https://in.jooble.org/jdp/1',
            },
          ],
        }),
      })
    );

    await fetchJoobleJobs(
      { inKey: inSecret, defaultKey: usSecret },
      {
        keywords: ['Software Engineer'],
        locations: ['Chennai', 'Dubai', 'Remote'],
        adzunaCountries: ['in'],
        excludedTitleWords: [],
        scamPhrases: [],
        freeEmailDomains: [],
        maxJobsPerRun: 40,
      }
    );

    const logs = logSpy.mock.calls.flat().join('\n');
    expect(logs).toContain('source=jooble region=in host=in.jooble.org keyConfigured=true');
    expect(logs).toContain('source=jooble region=ae host=ae.jooble.org keyConfigured=false');
    expect(logs).toContain('source=jooble region=remote host=jooble.org keyConfigured=true');
    expect(logs).not.toContain(inSecret);
    expect(logs).not.toContain(usSecret);
  });

  it('cleans malformed HTML and decodes entities in Jooble snippets', () => {
    const cleaned = cleanJoobleSnippet(
      '&nbsp;...<b>Develop</b> &amp; maintain &quot;React&quot; apps&#39; UI <i>unclosed'
    );
    expect(cleaned).toBe('...Develop & maintain "React" apps\' UI unclosed');
    expect(cleanJoobleSnippet('   &nbsp;  ')).toBeNull();
  });

  it('flags truncated/incomplete JDs in scoring and renders clickable hyperref links in resume LaTeX', () => {
    expect(isIncompleteDescription('&nbsp;...Short snippet...')).toBe(true);
    expect(isIncompleteDescription('A'.repeat(400))).toBe(false);

    const template = fs.readFileSync(
      path.resolve(process.cwd(), 'data/resume_template.tex'),
      'utf8'
    );
    const tex = renderResumeTex(template, masterProfile, {
      summaryId: masterProfile.summaries[0].id,
      coreSkillsOrder: ['React.js', 'TypeScript'],
      learningSkills: [],
      bullets: [{ id: masterProfile.experience[0].bullets[0].id }],
      projectIds: [masterProfile.projects[0].id],
      keywordsMatched: [],
    });

    expect(masterProfile.contact.links).toEqual([
      'https://www.linkedin.com/in/arbaaz-baig-84b0782a6/',
      'https://github.com/TZ-ArbaazBaig',
      'https://personal-portfolio-alpha-snowy-69.vercel.app/',
    ]);
    expect(tex).toContain(
      '\\href{https://www.linkedin.com/in/arbaaz-baig-84b0782a6/}{LinkedIn}'
    );
    expect(tex).toContain('\\href{https://github.com/TZ-ArbaazBaig}{GitHub}');
    expect(tex).toContain(
      '\\href{https://personal-portfolio-alpha-snowy-69.vercel.app/}{Portfolio}'
    );
  });

  it('instructs Gemini to treat OR alternative stacks fairly while preserving AND/experience/seniority rules', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const searchConfig: SearchConfig = {
      keywords: ['Backend Engineer', 'Full Stack Developer'],
      locations: ['Chennai', 'Remote'],
      adzunaCountries: ['in'],
      excludedTitleWords: ['intern'],
      scamPhrases: [],
      freeEmailDomains: [],
      maxJobsPerRun: 40,
    };
    const compactProfile: CompactProfile = {
      name: 'Arbaaz',
      location: 'Chennai',
      experienceYears: 1.5,
      coreSkills: ['React.js', 'TypeScript', 'Node.js', 'Express.js', 'MongoDB'],
      learningSkills: ['Java'],
      summary: 'Software Engineer with ~1.5 years of experience.',
    };

    const orJob = normalizeJob({
      title: 'Backend Engineer',
      company: 'Honhr',
      location: 'Chennai',
      source: 'jooble',
      url: 'https://in.jooble.org/jdp/101',
      description:
        'Build scalable backend APIs using Node.js or Python or Go with REST APIs and MongoDB.',
    });
    const andJob = normalizeJob({
      title: 'Full Stack Developer',
      company: 'StrictStack',
      location: 'Chennai',
      source: 'jooble',
      url: 'https://in.jooble.org/jdp/102',
      description:
        'Must have production experience in React, Python, and AWS.',
    });
    const seniorGapJob = normalizeJob({
      title: 'Senior Backend Engineer',
      company: 'SeniorCo',
      location: 'Chennai',
      source: 'jooble',
      url: 'https://in.jooble.org/jdp/103',
      description:
        'Backend role using Node.js or Python or Go. Minimum 5+ years of experience required.',
    });

    const prompt = buildBatchPrompt([orJob, andJob, seniorGapJob], compactProfile);
    expect(prompt).toContain('Alternative (OR) vs mandatory (AND) stacks');
    expect(prompt).toContain('do NOT penalize or list unchosen alternatives');
    expect(prompt).toContain('Continue penalizing genuinely mandatory (AND) technologies');

    const mockNotion = {
      pages: { create: vi.fn().mockResolvedValue({ id: 'page-1' }) },
      blocks: { children: { append: vi.fn().mockResolvedValue({}) } },
    } as unknown as Client;

    const caller = vi.fn().mockResolvedValue(
      JSON.stringify([
        {
          id: orJob.id,
          score: 76,
          reason: 'Matches Node.js, REST APIs, and MongoDB.',
          missingSkills: [],
        },
        {
          id: andJob.id,
          score: 52,
          reason: 'Missing mandatory Python and AWS.',
          missingSkills: ['Python', 'AWS'],
        },
        {
          id: seniorGapJob.id,
          score: 74,
          reason: 'Matches Node.js but requires 5+ years.',
          missingSkills: [],
        },
      ])
    );

    const summary = await scoreAndSaveJobs(
      [orJob, andJob, seniorGapJob],
      compactProfile,
      searchConfig,
      caller,
      mockNotion,
      'jobs-db',
      {
        minScore: 70,
        geminiOptions: { maxRetries: 0, sleep: async () => {} },
      }
    );

    expect(summary.passed.map((j) => j.title)).toEqual(['Backend Engineer']);
    expect(summary.skipped.map((j) => j.company).sort()).toEqual([
      'SeniorCo',
      'StrictStack',
    ]);
    const seniorSaved = summary.skipped.find((j) => j.company === 'SeniorCo');
    expect(seniorSaved?.score).toBeLessThanOrEqual(55);
    expect(seniorSaved?.scoreReason).toContain('Mandatory 5+ yrs vs ~1.5 yrs');
  });
});
