import { storedErrorText, STORED_ERROR_MAX } from '../server/lib/safe-error.js';

describe('storedErrorText', () => {
  test.each([
    'API request failed: 403',
    'Resolve error: 404',
    'Unlike failed',
    'Auto-Allow is off',
    'SoundCloud did not return a download link.',
  ])('keeps the fixed message %s', (text) => {
    expect(storedErrorText(text)).toBe(text);
  });

  test('a database error is only "Database error"', () => {
    expect(storedErrorText("Can't reach database server at `tracktoolkit-pg.postgres.database.azure.com:5432`")).toBe('Database error');
    expect(storedErrorText('\nInvalid `prisma.user.update()` invocation:\n\nAn operation failed')).toBe('Database error');
    expect(storedErrorText('postgresql://admin:hunter2@db.example:5432/app refused')).toBe('Database error');
    expect(storedErrorText('Timed out fetching a new connection from the connection pool.')).toBe('Database error');
  });

  test('credentials are redacted', () => {
    const out = storedErrorText('failed with Authorization: Bearer abc.def.ghi and refresh_token=r-123 and OAuth 2-xyz');
    expect(out).not.toMatch(/abc\.def\.ghi|r-123|2-xyz/);
  });

  test('an email becomes [email]', () => {
    expect(storedErrorText('no account for someone@example.com')).toBe('no account for [email]');
  });

  test('a link keeps only its host', () => {
    const out = storedErrorText('403 from https://cf-media.sndcdn.com/abc.mp3?Policy=xyz&Signature=sig&Key-Pair-Id=k');
    expect(out).toBe('403 from https://cf-media.sndcdn.com/…');
  });

  test('control characters cannot split or hide text', () => {
    expect(storedErrorText('line one\r\nline\u0000two​')).toBe('line one line two');
  });

  test('length is capped', () => {
    const out = storedErrorText('x'.repeat(5000));
    expect(out.length).toBe(STORED_ERROR_MAX);
  });

  test('is idempotent, so old rows can be cleaned on the way out', () => {
    for (const text of [
      'token=abc https://a.example/x?y=1 a@b.co Bearer q',
      'x'.repeat(5000),
      "Can't reach database server",
      'Unlike failed',
    ]) {
      const once = storedErrorText(text);
      expect(storedErrorText(once)).toBe(once);
    }
  });

  test.each([null, undefined, 42, {}, '', '   '])('%p is null', (value) => {
    expect(storedErrorText(value)).toBeNull();
  });
  test.each([
    'monkey: x failed',
    'turkey=1',
    'Remix (P2025 edit) failed',
    'Invalid P1234 title',
    'prismatic fail',
  ])('ordinary text is not mangled: %s', (text) => {
    expect(storedErrorText(text)).toBe(text);
  });

  test('a bare "key:" is still treated as a secret (ambiguous, so redacted)', () => {
    expect(storedErrorText('key: abc123')).not.toContain('abc123');
  });

  test('a secret after an underscore is still redacted', () => {
    expect(storedErrorText('x_token=abc123 failed')).not.toContain('abc123');
  });

  test('a schemeless signed link loses its signature', () => {
    const out = storedErrorText('403 cf-media.sndcdn.com/a.mp3?Policy=pp&Signature=ss&Key-Pair-Id=kk');
    expect(out).not.toMatch(/pp|ss|kk/);
  });

  test('long hostile input is cut before the regexes run', () => {
    const started = Date.now();
    storedErrorText('a'.repeat(200000));
    storedErrorText('a@a.'.repeat(50000));
    expect(Date.now() - started).toBeLessThan(500);
  });

  test('a Prisma code cut by the cap stays stable', () => {
    const text = `${'x'.repeat(295)} P12345 more`;
    const once = storedErrorText(text);
    expect(storedErrorText(once)).toBe(once);
  });
});
