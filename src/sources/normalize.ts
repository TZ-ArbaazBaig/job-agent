import crypto from 'node:crypto';
import type { Job, JobSource } from '../types.js';

export interface RawJobInput {
  title: string;
  company: string;
  location: string;
  source: JobSource;
  url: string;
  description?: string | null;
  recruiterEmail?: string | null;
}

const TRACKING_PARAMS = new Set([
  'trk',
  'trkemail',
  'refid',
  'trackingid',
  'fbclid',
  'gclid',
  'mc_cid',
  'mc_eid',
  'lipi',
  'midtoken',
  'midsig',
  'otp',
  'e',
  'src',
]);

/**
 * Strips known tracking parameters while keeping job-ID query params intact.
 */
export function cleanJobUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';

  try {
    const parsed = new URL(trimmed);
    parsed.hostname = parsed.hostname.toLowerCase();
    parsed.hash = '';

    for (const key of [...parsed.searchParams.keys()]) {
      const lower = key.toLowerCase();
      if (lower.startsWith('utm_') || TRACKING_PARAMS.has(lower)) {
        parsed.searchParams.delete(key);
      }
    }

    parsed.searchParams.sort();
    return parsed.toString();
  } catch {
    return trimmed;
  }
}

/**
 * Normalizes a company name by removing legal suffixes and punctuation.
 */
export function normalizeCompany(company: string): string {
  return company
    .toLowerCase()
    .replace(/\b(private limited|pvt\.?\s*ltd\.?|limited|ltd\.?|inc\.?|llc|llp|corp\.?|corporation|co\.?)\b/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalizes a job title for cross-source deduplication.
 */
export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\s+#]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Computes the deterministic SHA-1 dedupe key from normalized company + title.
 */
export function computeJobId(company: string, title: string): string {
  const normCompany = normalizeCompany(company);
  const normTitle = normalizeTitle(title);
  return crypto
    .createHash('sha1')
    .update(`${normCompany}|${normTitle}`)
    .digest('hex');
}

const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const IGNORED_EMAIL_PREFIXES = ['noreply', 'no-reply', 'donotreply', 'do-not-reply', 'jobs-noreply', 'mailer-daemon'];

/**
 * Extracts the first plausible recruiter email from job text, ignoring no-reply addresses.
 */
export function extractRecruiterEmail(text: string | null | undefined): string | null {
  if (!text) return null;
  const matches = text.match(EMAIL_REGEX);
  if (!matches) return null;

  for (const email of matches) {
    const local = email.split('@')[0]?.toLowerCase() ?? '';
    if (!IGNORED_EMAIL_PREFIXES.some((prefix) => local.startsWith(prefix))) {
      return email.toLowerCase();
    }
  }
  return null;
}

/**
 * Converts a raw job record from any source into the canonical Job model.
 */
export function normalizeJob(raw: RawJobInput): Job {
  const title = raw.title.trim();
  const company = raw.company.trim() || 'Unknown Company';
  const location = raw.location.trim() || 'Not specified';
  const canonicalUrl = cleanJobUrl(raw.url);
  const id = computeJobId(company, title);
  const description = raw.description?.trim() ? raw.description.trim() : null;
  const recruiterEmail =
    raw.recruiterEmail?.trim().toLowerCase() ||
    extractRecruiterEmail(description);

  return {
    id,
    shortId: id.slice(0, 12),
    canonicalUrl,
    title,
    company,
    location,
    source: raw.source,
    url: canonicalUrl || raw.url.trim(),
    description,
    recruiterEmail,
    score: null,
    scoreReason: null,
    status: 'New',
    sendAttemptedAt: null,
    learningUsed: [],
    resumeFileId: null,
    resumeFileName: null,
    emailSubject: null,
    emailBody: null,
    notionPageId: null,
  };
}
