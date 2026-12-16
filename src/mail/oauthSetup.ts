import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { google } from 'googleapis';

export const REQUIRED_GMAIL_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
] as const;

export interface LoopbackAuthUrlParams {
  clientId: string;
  redirectUri: string;
  loginHint: string;
  state: string;
}

export interface ExchangeAndVerifyDeps {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  expectedEmail: string;
  envPath?: string;
  backupDir?: string;
  exchangeCodeFn?: (args: {
    code: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
  }) => Promise<{ accessToken?: string | null; refreshToken?: string | null }>;
  verifyTokenFn?: (args: {
    clientId: string;
    clientSecret: string;
    accessToken: string;
    refreshToken: string;
  }) => Promise<{ email: string; scopes: string[] }>;
}

/**
 * Builds a Google OAuth 2.0 authorization URL with offline access,
 * explicit consent prompt, and login_hint locked to the profile email.
 */
export function buildLoopbackAuthUrl(params: LoopbackAuthUrlParams): string {
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', REQUIRED_GMAIL_SCOPES.join(' '));
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('login_hint', params.loginHint);
  url.searchParams.set('state', params.state);
  return url.toString();
}

/**
 * Validates the loopback callback query parameters, enforcing CSRF state match.
 */
export function parseLoopbackCallback(
  requestUrl: string,
  expectedState: string
): { code: string } {
  const parsed = new URL(requestUrl, 'http://127.0.0.1');
  const error = parsed.searchParams.get('error');
  if (error) {
    throw new Error(`Google OAuth returned error: ${error}`);
  }
  const returnedState = parsed.searchParams.get('state') ?? '';
  if (!expectedState || returnedState !== expectedState) {
    throw new Error('OAuth state mismatch; aborting authorization');
  }
  const code = parsed.searchParams.get('code')?.trim() ?? '';
  if (!code) {
    throw new Error('OAuth callback missing authorization code');
  }
  return { code };
}

/**
 * Updates only GOOGLE_REFRESH_TOKEN in an env file string, preserving all other lines.
 */
export function updateEnvRefreshToken(
  envContent: string,
  newRefreshToken: string
): string {
  const eol = envContent.includes('\r\n') ? '\r\n' : '\n';
  const lines = envContent.split(/\r?\n/);
  let replaced = false;

  const updatedLines = lines.map((line) => {
    if (/^\s*GOOGLE_REFRESH_TOKEN\s*=/.test(line)) {
      replaced = true;
      return `GOOGLE_REFRESH_TOKEN=${newRefreshToken}`;
    }
    return line;
  });

  if (!replaced) {
    if (updatedLines.length > 0 && updatedLines[updatedLines.length - 1] === '') {
      updatedLines.splice(
        updatedLines.length - 1,
        0,
        `GOOGLE_REFRESH_TOKEN=${newRefreshToken}`
      );
    } else {
      updatedLines.push(`GOOGLE_REFRESH_TOKEN=${newRefreshToken}`);
    }
  }

  return updatedLines.join(eol);
}

async function defaultExchangeCode(args: {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}): Promise<{ accessToken?: string | null; refreshToken?: string | null }> {
  const oauth2 = new google.auth.OAuth2(
    args.clientId,
    args.clientSecret,
    args.redirectUri
  );
  const { tokens } = await oauth2.getToken(args.code);
  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
  };
}

async function defaultVerifyToken(args: {
  clientId: string;
  clientSecret: string;
  accessToken: string;
  refreshToken: string;
}): Promise<{ email: string; scopes: string[] }> {
  const oauth2 = new google.auth.OAuth2(args.clientId, args.clientSecret);
  oauth2.setCredentials({
    access_token: args.accessToken,
    refresh_token: args.refreshToken,
  });

  const gmail = google.gmail({ version: 'v1', auth: oauth2 });
  const profile = await gmail.users.getProfile({ userId: 'me' });
  const email = profile.data.emailAddress?.trim() ?? '';

  const tokenInfo = await oauth2.getTokenInfo(args.accessToken);
  const scopes = tokenInfo.scopes ?? [];

  return { email, scopes };
}

/**
 * Exchanges an authorization code for tokens, verifies the refresh token,
 * verifies the authenticated Gmail address and scopes, backs up .env, and
 * updates only GOOGLE_REFRESH_TOKEN.
 */
export async function exchangeVerifyAndSaveToken(
  deps: ExchangeAndVerifyDeps
): Promise<{ email: string; backupPath: string; scopes: string[] }> {
  const exchangeFn = deps.exchangeCodeFn ?? defaultExchangeCode;
  const verifyFn = deps.verifyTokenFn ?? defaultVerifyToken;

  const tokens = await exchangeFn({
    code: deps.code,
    clientId: deps.clientId,
    clientSecret: deps.clientSecret,
    redirectUri: deps.redirectUri,
  });

  const refreshToken = tokens.refreshToken?.trim();
  if (!refreshToken) {
    throw new Error(
      'Google did not return a refresh_token; leaving .env unchanged'
    );
  }
  const accessToken = tokens.accessToken?.trim();
  if (!accessToken) {
    throw new Error(
      'Google did not return an access_token for verification; leaving .env unchanged'
    );
  }

  const verified = await verifyFn({
    clientId: deps.clientId,
    clientSecret: deps.clientSecret,
    accessToken,
    refreshToken,
  });

  if (
    verified.email.trim().toLowerCase() !==
    deps.expectedEmail.trim().toLowerCase()
  ) {
    throw new Error(
      `Authenticated Gmail account (${verified.email}) does not match expected ${deps.expectedEmail}; leaving .env unchanged`
    );
  }

  for (const requiredScope of REQUIRED_GMAIL_SCOPES) {
    if (!verified.scopes.includes(requiredScope)) {
      throw new Error(
        `Missing required OAuth scope (${requiredScope}); leaving .env unchanged`
      );
    }
  }

  const envPath = deps.envPath ?? path.resolve(process.cwd(), '.env');
  const existingEnv = await fs.readFile(envPath, 'utf8');

  const backupDir = deps.backupDir ?? path.resolve(process.cwd(), 'out');
  await fs.mkdir(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(backupDir, `.env.backup.${stamp}`);
  await fs.writeFile(backupPath, existingEnv, { encoding: 'utf8', mode: 0o600 });

  const updatedEnv = updateEnvRefreshToken(existingEnv, refreshToken);
  await fs.writeFile(envPath, updatedEnv, { encoding: 'utf8', mode: 0o600 });

  return {
    email: verified.email,
    backupPath,
    scopes: verified.scopes,
  };
}

async function runInteractive(): Promise<void> {
  dotenv.config();

  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    throw new Error(
      'GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set in .env'
    );
  }

  const profileRaw = await fs.readFile(
    path.resolve(process.cwd(), 'data/master_profile.json'),
    'utf8'
  );
  const profile = JSON.parse(profileRaw) as { contact?: { email?: string } };
  const expectedEmail = profile.contact?.email?.trim();
  if (!expectedEmail) {
    throw new Error('data/master_profile.json is missing contact.email');
  }

  const state = crypto.randomBytes(24).toString('hex');

  const { code, redirectUri } = await new Promise<{
    code: string;
    redirectUri: string;
  }>((resolve, reject) => {
    let boundRedirectUri = '';
    const server = http.createServer((req, res) => {
      if (!req.url || !req.url.startsWith('/callback')) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }

      try {
        const result = parseLoopbackCallback(req.url, state);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          '<h2>Authorization received.</h2><p>You can close this tab and return to the terminal.</p>'
        );
        server.close(() =>
          resolve({ code: result.code, redirectUri: boundRedirectUri })
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(msg);
        server.close(() => reject(err));
      }
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to bind ephemeral port')));
        return;
      }

      boundRedirectUri = `http://127.0.0.1:${addr.port}/callback`;
      const authUrl = buildLoopbackAuthUrl({
        clientId,
        redirectUri: boundRedirectUri,
        loginHint: expectedEmail,
        state,
      });

      console.log(
        `\n[mail:oauth] Open this URL in your browser and sign in as ${expectedEmail}:\n\n${authUrl}\n`
      );
      console.log('[mail:oauth] Waiting for OAuth callback on 127.0.0.1...');
    });
  });

  const result = await exchangeVerifyAndSaveToken({
    code,
    clientId,
    clientSecret,
    redirectUri,
    expectedEmail,
  });

  console.log(
    `[mail:oauth] Verified ${result.email} with scopes (${result.scopes.join(', ')}) and updated GOOGLE_REFRESH_TOKEN in .env (backup: ${result.backupPath}).`
  );
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  runInteractive().catch((err) => {
    console.error(
      '[mail:oauth] Failed:',
      err instanceof Error ? err.message : err
    );
    process.exitCode = 1;
  });
}
