export type JobSource =
  | 'naukri'
  | 'linkedin'
  | 'adzuna'
  | 'jooble'
  | 'remotive'
  | 'jobicy';

export type JobStatus =
  | 'New'
  | 'Notified'
  | 'Sending'
  | 'Send Uncertain'
  | 'Applied (Email)'
  | 'Applied (Portal)'
  | 'Skipped'
  | 'Replied'
  | 'Interview'
  | 'Offer'
  | 'Rejected'
  | 'No Response';

export interface Job {
  id: string;
  shortId: string;
  canonicalUrl: string;
  title: string;
  company: string;
  location: string;
  source: JobSource;
  url: string;
  description: string | null;
  recruiterEmail: string | null;
  score: number | null;
  scoreReason: string | null;
  status: JobStatus;
  sendAttemptedAt: string | null;
  learningUsed: string[];
  resumeFileId: string | null;
  resumeFileName: string | null;
  emailSubject: string | null;
  emailBody: string | null;
  notionPageId: string | null;
  appliedDate?: string | null;
  followUpDate?: string | null;
  notes?: string | null;
}

export type JobUpdatePatch = Partial<
  Omit<Job, 'id' | 'shortId' | 'notionPageId'>
>;
