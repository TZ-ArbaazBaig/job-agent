import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { MasterProfile, TailorPlan } from '../ai/tailor.js';
import { renderResumeTex } from './render.js';
import { dropLowestPriorityBullet } from './validate.js';

const execFileAsync = promisify(execFile);

/**
 * Formats the output PDF file name: Arbaaz_<Company>_<YYYY-MM-DD>.pdf
 */
export function buildResumeFilename(
  company: string,
  date: Date = new Date()
): string {
  const safeCompany =
    company
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'Company';
  const isoDate = date.toISOString().slice(0, 10);
  return `Arbaaz_${safeCompany}_${isoDate}.pdf`;
}

/**
 * Counts pages in a PDF buffer using PDF `/Type /Page` markers.
 */
export function countPdfPages(pdfBuffer: Buffer): number {
  const content = pdfBuffer.toString('latin1');
  const matches = content.match(/\/Type\s*\/Page\b(?!s)/g);
  return matches ? matches.length : 1;
}

/**
 * Compiles LaTeX content into a PDF buffer via Tectonic.
 */
export async function compileLatexWithTectonic(
  texContent: string,
  outDir: string,
  pdfFileName: string
): Promise<Buffer> {
  await fs.mkdir(outDir, { recursive: true });
  const baseName = path.basename(pdfFileName, '.pdf');
  const texPath = path.join(outDir, `${baseName}.tex`);
  const pdfPath = path.join(outDir, `${baseName}.pdf`);

  await fs.writeFile(texPath, texContent, 'utf8');
  await execFileAsync('tectonic', ['--outdir', outDir, texPath]);

  return fs.readFile(pdfPath);
}

export type PdfCompiler = (
  texContent: string,
  outDir: string,
  pdfFileName: string
) => Promise<Buffer>;

/**
 * Renders and compiles a resume PDF, enforcing the 1-page limit by dropping
 * lowest-priority bullets up to 3 times if needed.
 */
export async function compileOnePageResume(
  template: string,
  profile: MasterProfile,
  initialPlan: TailorPlan,
  outDir: string,
  pdfFileName: string,
  compiler: PdfCompiler = compileLatexWithTectonic
): Promise<{ pdfBuffer: Buffer; finalPlan: TailorPlan; pages: number }> {
  let currentPlan: TailorPlan | null = initialPlan;
  const maxAttempts = 4; // initial + up to 3 bullet-drop retries

  for (let attempt = 0; attempt < maxAttempts && currentPlan; attempt++) {
    const tex = renderResumeTex(template, profile, currentPlan);
    const pdfBuffer = await compiler(tex, outDir, pdfFileName);
    const pages = countPdfPages(pdfBuffer);

    if (pages <= 1) {
      return { pdfBuffer, finalPlan: currentPlan, pages };
    }

    currentPlan = dropLowestPriorityBullet(currentPlan);
  }

  throw new Error('Could not fit tailored resume onto 1 page after bullet drops');
}
