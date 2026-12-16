import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildLoopbackAuthUrl,
  exchangeVerifyAndSaveToken,
  parseLoopbackCallback,
  REQUIRED_GMAIL_SCOPES,
  updateEnvRefreshToken,
} from '../src/mail/oauthSetup.js';

describe('Local loopback Gmail OAuth setup (src/mail/oauthSetup.ts)', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const dir of tempDirs) {
      await fs.rm(dir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  it('builds OAuth URL with access_type=offline, prompt=consent, login_hint, and both Gmail scopes', () => {
    const authUrl = buildLoopbackAuthUrl({
      clientId: 'client-123',
      redirectUri: 'http://127.0.0.1:54321/callback',
      loginHint: 'arbaazbaig98@gmail.com',
      state: 'csrf-state-xyz',
    });

    const parsed = new URL(authUrl);
    expect(parsed.origin + parsed.pathname).toBe(
      'https://accounts.google.com/o/oauth2/v2/auth'
    );
    expect(parsed.searchParams.get('client_id')).toBe('client-123');
    expect(parsed.searchParams.get('redirect_uri')).toBe(
      'http://127.0.0.1:54321/callback'
    );
    expect(parsed.searchParams.get('response_type')).toBe('code');
    expect(parsed.searchParams.get('access_type')).toBe('offline');
    expect(parsed.searchParams.get('prompt')).toBe('consent');
    expect(parsed.searchParams.get('login_hint')).toBe('arbaazbaig98@gmail.com');
    expect(parsed.searchParams.get('state')).toBe('csrf-state-xyz');
    expect(parsed.searchParams.get('scope')).toBe(
      REQUIRED_GMAIL_SCOPES.join(' ')
    );
  });

  it('validates CSRF state and rejects mismatched state or OAuth errors', () => {
    expect(() =>
      parseLoopbackCallback('/callback?code=abc&state=wrong', 'expected-state')
    ).toThrow(/state mismatch/);

    expect(() =>
      parseLoopbackCallback('/callback?error=access_denied&state=expected-state', 'expected-state')
    ).toThrow(/access_denied/);

    expect(
      parseLoopbackCallback('/callback?code=auth-code-1&state=expected-state', 'expected-state')
    ).toEqual({ code: 'auth-code-1' });
  });

  it('updates only GOOGLE_REFRESH_TOKEN in .env while preserving all other variables', () => {
    const original = [
      'GOOGLE_CLIENT_ID=keep-id',
      'GOOGLE_CLIENT_SECRET=keep-secret',
      'GOOGLE_REFRESH_TOKEN=old-token',
      'DRY_RUN=true',
      '',
    ].join('\n');

    const updated = updateEnvRefreshToken(original, 'new-refresh-token');
    expect(updated).toContain('GOOGLE_CLIENT_ID=keep-id');
    expect(updated).toContain('GOOGLE_CLIENT_SECRET=keep-secret');
    expect(updated).toContain('GOOGLE_REFRESH_TOKEN=new-refresh-token');
    expect(updated).toContain('DRY_RUN=true');
    expect(updated).not.toContain('old-token');
  });

  it('refuses to update .env when refresh_token is missing, email mismatches, or scopes are missing', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oauth-test-'));
    tempDirs.push(tmpDir);
    const envPath = path.join(tmpDir, '.env');
    const backupDir = path.join(tmpDir, 'backups');
    const initialEnv =
      'GOOGLE_CLIENT_ID=cid\nGOOGLE_CLIENT_SECRET=csec\nGOOGLE_REFRESH_TOKEN=old-token\nDRY_RUN=true\n';
    await fs.writeFile(envPath, initialEnv, 'utf8');

    // 1) Missing refresh_token
    await expect(
      exchangeVerifyAndSaveToken({
        code: 'c1',
        clientId: 'cid',
        clientSecret: 'csec',
        redirectUri: 'http://127.0.0.1:1234/callback',
        expectedEmail: 'arbaazbaig98@gmail.com',
        envPath,
        backupDir,
        exchangeCodeFn: async () => ({ accessToken: 'acc', refreshToken: null }),
      })
    ).rejects.toThrow(/did not return a refresh_token/);
    expect(await fs.readFile(envPath, 'utf8')).toBe(initialEnv);

    // 2) Account mismatch
    await expect(
      exchangeVerifyAndSaveToken({
        code: 'c2',
        clientId: 'cid',
        clientSecret: 'csec',
        redirectUri: 'http://127.0.0.1:1234/callback',
        expectedEmail: 'arbaazbaig98@gmail.com',
        envPath,
        backupDir,
        exchangeCodeFn: async () => ({
          accessToken: 'acc',
          refreshToken: '1//new-token',
        }),
        verifyTokenFn: async () => ({
          email: 'arbaazbaig9876@gmail.com',
          scopes: [...REQUIRED_GMAIL_SCOPES],
        }),
      })
    ).rejects.toThrow(/does not match/);
    expect(await fs.readFile(envPath, 'utf8')).toBe(initialEnv);

    // 3) Missing gmail.send scope
    await expect(
      exchangeVerifyAndSaveToken({
        code: 'c3',
        clientId: 'cid',
        clientSecret: 'csec',
        redirectUri: 'http://127.0.0.1:1234/callback',
        expectedEmail: 'arbaazbaig98@gmail.com',
        envPath,
        backupDir,
        exchangeCodeFn: async () => ({
          accessToken: 'acc',
          refreshToken: '1//new-token',
        }),
        verifyTokenFn: async () => ({
          email: 'arbaazbaig98@gmail.com',
          scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
        }),
      })
    ).rejects.toThrow(/Missing required OAuth scope/);
    expect(await fs.readFile(envPath, 'utf8')).toBe(initialEnv);
  });

  it('backs up .env and updates only GOOGLE_REFRESH_TOKEN after full verification', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oauth-ok-'));
    tempDirs.push(tmpDir);
    const envPath = path.join(tmpDir, '.env');
    const backupDir = path.join(tmpDir, 'backups');
    const initialEnv =
      'GOOGLE_CLIENT_ID=cid\nGOOGLE_CLIENT_SECRET=csec\nGOOGLE_REFRESH_TOKEN=old-token\nDRY_RUN=true\n';
    await fs.writeFile(envPath, initialEnv, 'utf8');

    const res = await exchangeVerifyAndSaveToken({
      code: 'c4',
      clientId: 'cid',
      clientSecret: 'csec',
      redirectUri: 'http://127.0.0.1:1234/callback',
      expectedEmail: 'arbaazbaig98@gmail.com',
      envPath,
      backupDir,
      exchangeCodeFn: async () => ({
        accessToken: 'acc',
        refreshToken: '1//verified-new-token',
      }),
      verifyTokenFn: async () => ({
        email: 'arbaazbaig98@gmail.com',
        scopes: [...REQUIRED_GMAIL_SCOPES],
      }),
    });

    expect(res.email).toBe('arbaazbaig98@gmail.com');
    expect(await fs.readFile(res.backupPath, 'utf8')).toBe(initialEnv);
    const updated = await fs.readFile(envPath, 'utf8');
    expect(updated).toContain('GOOGLE_CLIENT_ID=cid');
    expect(updated).toContain('GOOGLE_CLIENT_SECRET=csec');
    expect(updated).toContain('GOOGLE_REFRESH_TOKEN=1//verified-new-token');
    expect(updated).toContain('DRY_RUN=true');
  });
});
