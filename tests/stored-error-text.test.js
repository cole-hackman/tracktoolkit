import { storedErrorText, cleanLogMetadata, WITHHELD_ERROR_TEXT } from '../server/lib/safe-error.js';

const W = WITHHELD_ERROR_TEXT;

describe('storedErrorText', () => {
  test.each([
    'API request failed: 403',
    'API request failed after token refresh: 401',
    'Token refresh failed',
    'Resolve error: 404',
    'fetch failed',
    'Unlike failed',
    'Like failed',
    'Resolve failed',
    'Auto-Allow is off',
    'SoundCloud did not return a download link.',
    'The artist may have turned downloads off.',
    'Error opening a TLS connection: bad certificate for db host',
    'Remix (P2025 edit) failed',
    'Track Prisma - Lights blocked',
    'upstream_error',
    'invalid_redirect_target',
    'timeout',
    'Invalid track id: expected a positive integer',
    'Followed user not found',
  ])('keeps %s', (text) => {
    expect(storedErrorText(text)).toBe(text);
  });

  test('keeps only the fixed ending of the client JSON error', () => {
    expect(storedErrorText('/me/likes: empty response (status 502)')).toBe('empty response (status 502)');
  });

  test.each([
    // database and network text naming a host or address
    "Can't reach database server at `tracktoolkit-pg.postgres.database.azure.com:5432`",
    "Can't reach database​server at `host:5432`",
    '\nInvalid `prisma.user.update()` invocation:\n\nAn operation failed',
    'getaddrinfo ENOTFOUND tracktoolkit-pg.postgres.database.azure.com',
    'connect ECONNREFUSED 10.0.0.5:5432',
    'postgresql://admin:hunter2@db.example:5432/app refused',
    'redis://default:pw@localhost:6379 down',
    // credentials in every shape the reviews found
    'authToken=abc123',
    '{"accessToken":"abc123"}',
    'apiKey: abc123',
    'clientSecret=abc123',
    'AccountKey=abc123;',
    'password: "my secret pass"',
    'Cookie: tt_session=s%3Aabc.sig',
    'Authorization: Basic dXNlcjpwYXNz',
    'Bearer abcdef',
    'failed with session abc',
    // links, emails, signed parameters
    '403 from https://cf-media.sndcdn.com/abc.mp3?Policy=xyz&Signature=sig',
    '403 cf-media.sndcdn.com/a.mp3?Policy=pp',
    'see page#Signature=abc',
    'X-Amz-Credential=AKIAEXAMPLE',
    'no account for someone@example.com',
    // too long to be a plain sentence
    'x'.repeat(201),
    // the substring test over-withholds, which is the safe direction
    'monkey: x failed',
    // found by the third review
    'to\u200bken is abc123',
    'a\u0000uth failed',
    "Can't reach database server at tracktoolkit-pg port 5432",
    'getaddrinfo ENOTFOUND tracktoolkit-pg',
    'connect ECONNREFUSED 10 0 0 5 port 5432',
    'fe80::1 unreachable',
    '::1 refused',
    'Invalid value 2-290059-123456789-AbCdEfGhIjKlMnOp',
    'client 7f3a9b2c4d5e6f708192a3b4c5d6e7f8 rejected',
    'eyJhbGciOiJIUzI1NiJ9',
    // found by the fourth review
    'correcthorsebatterystaplecorrecthorsebat',
    'getaddrinfo_enotfound',
    'connect fe80:abcd:ef01:ff00:aaaa:bbbb:cccc:dddd',
    '4111111111111111',
    '4111-1111-1111-1111',
  ])('withholds %s', (text) => {
    expect(storedErrorText(text)).toBe(W);
  });

  test('control characters become spaces before the check', () => {
    expect(storedErrorText('line one\r\nline\u0000two​')).toBe('line one line two');
  });

  test('is idempotent, including on long and odd input', () => {
    const inputs = [
      W, 'Unlike failed', 'x'.repeat(5000), `${'x'.repeat(288)} Bearer abcdef tail`,
      'HTTPS://abc.example.com', 'API request failed: 403', 'a'.repeat(200),
    ];
    for (let i = 0; i < 2000; i += 1) {
      inputs.push(Array.from({ length: 1 + (i % 260) }, (_, j) => ' a.:=/@​kK9'[(i * 7 + j * 13) % 14]).join(''));
    }
    for (const text of inputs) {
      const once = storedErrorText(text);
      expect(storedErrorText(once)).toBe(once);
    }
  });

  test('hostile length returns at once', () => {
    const started = Date.now();
    storedErrorText('a'.repeat(200000));
    storedErrorText('a@a.'.repeat(50000));
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test.each([null, undefined, 42, {}, [], new String('x'), '', '   '])('%p is null', (value) => {
    expect(storedErrorText(value)).toBeNull();
  });
});

describe('cleanLogMetadata', () => {
  test('cleans reason and keeps the rest', () => {
    expect(cleanLogMetadata({ site: 'droploud', reason: 'failed for a@b.co', trackIds: [1] }))
      .toEqual({ site: 'droploud', reason: W, trackIds: [1] });
    expect(cleanLogMetadata({ reason: 'Auto-Allow is off' })).toEqual({ reason: 'Auto-Allow is off' });
  });

  test('drops an empty reason and leaves other shapes alone', () => {
    expect(cleanLogMetadata({ reason: '', a: 1 })).toEqual({ a: 1 });
    expect(cleanLogMetadata(null)).toBeNull();
    expect(cleanLogMetadata([1])).toEqual([1]);
    const plain = { a: 1 };
    expect(cleanLogMetadata(plain)).toBe(plain);
  });
});
