import type { MasterProfile, TailorPlan } from '../ai/tailor.js';

/**
 * Sanitizes Unicode punctuation (smart quotes, em/en dashes, bullets) and strips emojis/non-ASCII
 * before LaTeX escaping so Tectonic compiles reliably.
 */
export function sanitizeUnicode(input: string): string {
  return input
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u2014\u2013]/g, '--')
    .replace(/\u2022/g, '-')
    .replace(/\u00B7/g, ' | ')
    .replace(/\u00A0/g, ' ')
    .replace(/[^\x20-\x7E\n\r\t]/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/**
 * Escapes LaTeX special characters (& % $ # _ { } ~ ^ \) after Unicode sanitization.
 */
export function escapeLatex(input: string): string {
  const clean = sanitizeUnicode(input);
  return clean
    .replace(/\\/g, '\\textbackslash{}')
    .replace(/&/g, '\\&')
    .replace(/%/g, '\\%')
    .replace(/\$/g, '\\$')
    .replace(/#/g, '\\#')
    .replace(/_/g, '\\_')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/~/g, '\\textasciitilde{}')
    .replace(/\^/g, '\\textasciicircum{}');
}

function escapeLatexUrl(url: string): string {
  return url
    .trim()
    .replace(/\\/g, '')
    .replace(/%/g, '\\%')
    .replace(/#/g, '\\#');
}

function getLinkLabel(url: string): string {
  const lower = url.toLowerCase();
  if (lower.includes('linkedin.com')) return 'LinkedIn';
  if (lower.includes('github.com')) return 'GitHub';
  return 'Portfolio';
}

/**
 * Formats a contact link as a clickable hyperref link when it is an HTTP(S) URL.
 */
export function formatContactLink(link: string): string {
  const clean = link.trim();
  if (!clean) return '';
  if (/^https?:\/\//i.test(clean)) {
    return `\\href{${escapeLatexUrl(clean)}}{${escapeLatex(getLinkLabel(clean))}}`;
  }
  return escapeLatex(clean);
}

/**
 * Renders a validated TailorPlan and MasterProfile into a complete LaTeX document.
 */
export function renderResumeTex(
  template: string,
  profile: MasterProfile,
  plan: TailorPlan
): string {
  const summaryText =
    profile.summaries.find((s) => s.id === plan.summaryId)?.text ??
    profile.summaries[0]?.text ??
    '';

  const contactParts = [
    profile.contact.email
      ? `\\href{mailto:${escapeLatexUrl(profile.contact.email)}}{${escapeLatex(profile.contact.email)}}`
      : '',
    profile.contact.phone ? escapeLatex(profile.contact.phone) : '',
    profile.contact.location ? escapeLatex(profile.contact.location) : '',
    ...profile.contact.links.map(formatContactLink),
  ].filter(Boolean);

  const selectedBulletMap = new Map(
    plan.bullets.map((b) => [b.id, b.text])
  );

  const experienceBlocks = profile.experience
    .map((exp) => {
      const bullets = exp.bullets
        .filter((b) => selectedBulletMap.has(b.id))
        .map((b) => {
          const text = selectedBulletMap.get(b.id) ?? b.text;
          return `  \\item ${escapeLatex(text)}`;
        });

      if (bullets.length === 0) return '';

      return [
        `\\textbf{${escapeLatex(exp.role)}} \\hfill ${escapeLatex(exp.dates)}\\\\`,
        `\\textit{${escapeLatex(exp.company)}}`,
        '\\begin{itemize}',
        ...bullets,
        '\\end{itemize}',
      ].join('\n');
    })
    .filter(Boolean)
    .join('\n\\vspace{4pt}\n');

  const selectedProjectIds = new Set(
    plan.projectIds.length > 0
      ? plan.projectIds
      : profile.projects.map((p) => p.id)
  );

  const projectBlocks = profile.projects
    .filter((p) => selectedProjectIds.has(p.id))
    .map((proj) => {
      const bullets = proj.bullets.map(
        (b) => `  \\item ${escapeLatex(selectedBulletMap.get(b.id) ?? b.text)}`
      );
      const stackLine = proj.stack
        ? ` \\textit{(${escapeLatex(proj.stack)})}`
        : '';
      return [
        `\\textbf{${escapeLatex(proj.name)}}${stackLine}`,
        '\\begin{itemize}',
        ...bullets,
        '\\end{itemize}',
      ].join('\n');
    })
    .join('\n\\vspace{3pt}\n');

  const educationBlocks = profile.education
    .map(
      (edu) =>
        `\\textbf{${escapeLatex(edu.degree)}} \\hfill ${escapeLatex(edu.dates)}\\\\\n${escapeLatex(edu.institution)} \\hfill ${escapeLatex(edu.score)}`
    )
    .join('\n\\\\[3pt]\n');

  const learningLine =
    plan.learningSkills.length > 0
      ? `\n\\textbf{Currently learning / Familiar with:} ${plan.learningSkills.map(escapeLatex).join(', ')}`
      : '';

  return template
    .replace('{{NAME}}', escapeLatex(profile.name))
    .replace('{{HEADLINE}}', escapeLatex(profile.headline ?? ''))
    .replace('{{CONTACT}}', contactParts.join(' $|$ '))
    .replace('{{SUMMARY}}', escapeLatex(summaryText))
    .replace('{{EXPERIENCE}}', experienceBlocks)
    .replace('{{PROJECTS}}', projectBlocks)
    .replace('{{EDUCATION}}', educationBlocks)
    .replace('{{SKILLS}}', plan.coreSkillsOrder.map(escapeLatex).join(', '))
    .replace('{{LEARNING}}', learningLine);
}
