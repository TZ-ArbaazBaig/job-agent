import type { TailorMode } from '../ai/tailor.js';

export interface DispatchTailorInput {
  repo: string;
  token: string;
  shortId: string;
  mode: TailorMode;
  ref?: string;
}

/**
 * Triggers `.github/workflows/tailor.yml` via GitHub Actions workflow_dispatch API.
 */
export async function dispatchTailorWorkflow(
  input: DispatchTailorInput
): Promise<void> {
  const ref = input.ref ?? 'main';
  const url = `https://api.github.com/repos/${input.repo}/actions/workflows/tailor.yml/dispatches`;

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${input.token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: JSON.stringify({
      ref,
      inputs: {
        shortId: input.shortId,
        mode: input.mode,
      },
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(
      `GitHub workflow_dispatch failed (${res.status}): ${text.slice(0, 200)}`
    );
  }
}
