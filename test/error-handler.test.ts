// TASK-5394: a 5xx is logged in full and answered with nothing internal; the
// log never carries the session cookie. Driven through app.inject().
//
// The throwing routes sit under '/assets/*' because that pattern is already in
// PUBLIC_ROUTES and nothing registers it yet — so the gate lets them through
// with no database.

import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';

const COOKIE_VALUE = 's%3A42.supersecretsignature';

function capturingApp() {
  const lines: string[] = [];
  const app = buildApp({
    logger: { level: 'info', stream: { write: (s: string) => void lines.push(s) } },
  });
  app.get<{ Params: { '*': string } }>('/assets/*', async (req) => {
    if (req.params['*'] === 'bad') {
      throw Object.assign(new Error('bad input here'), { statusCode: 400 });
    }
    throw new Error('relation secret_table does not exist');
  });
  return { app, lines };
}

describe('error handler', () => {
  it('logs a 5xx in full and returns only { error: internal }', async () => {
    const { app, lines } = capturingApp();
    const res = await app.inject({
      method: 'GET',
      url: '/assets/boom',
      headers: { cookie: `warmind_session=${COOKIE_VALUE}`, authorization: 'Bearer tok-abc' },
    });

    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ error: 'internal' });
    expect(res.json().requestId).toBeTruthy();
    expect(res.body).not.toContain('secret_table');
    expect(res.body).not.toContain('at ');

    const log = lines.join('');
    const errorLines = lines.filter((l) => l.includes('secret_table'));
    expect(errorLines).toHaveLength(1);
    expect(JSON.parse(errorLines[0] ?? '{}').err.stack).toContain('relation secret_table does not exist');
    expect(log).not.toContain(COOKIE_VALUE);
    expect(log).not.toContain('tok-abc');
    await app.close();
  });

  it('leaves a 4xx body unchanged', async () => {
    const { app } = capturingApp();
    const res = await app.inject({ method: 'GET', url: '/assets/bad' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ statusCode: 400, message: 'bad input here' });
    await app.close();
  });
});
