/**
 * preventKeyLeakage rewrites every JSON response on /api. It used to delete
 * any field whose name merely contained "key", which took `key` off every flag
 * in /api/admin/experiments (the console then asked for
 * /experiments/undefined/readout and showed "Could not load the readout") and
 * `artist_key` off every catalog artist row. Secret-shaped names must still go.
 */

const { preventKeyLeakage } = await import('../server/middleware/security.js');

function send(data) {
  let sent;
  const res = { json: (body) => { sent = body; return res; } };
  preventKeyLeakage({}, res, () => {});
  res.json(data);
  return sent;
}

describe('preventKeyLeakage', () => {
  test('keeps identifiers that only contain the word key', () => {
    const body = send({
      flags: [{ key: 'guided-first-run', experimentKey: 'guided-first-run' }],
      artists: [{ artist_key: '123', artistName: 'A' }],
      keyword: 'house',
      keywords: ['house'],
      totalKey: 'tracks',
      cursorKey: 'next',
    });
    expect(body.flags[0]).toEqual({ key: 'guided-first-run', experimentKey: 'guided-first-run' });
    expect(body.artists[0].artist_key).toBe('123');
    expect(body.keyword).toBe('house');
    expect(body.keywords).toEqual(['house']);
    expect(body.totalKey).toBe('tracks');
    expect(body.cursorKey).toBe('next');
  });

  test('still removes secret-shaped fields at any depth', () => {
    const body = send({
      user: {
        id: 'u1',
        tokens: [{ encrypted: 'x' }],
        password: 'p',
        nested: {
          api_key: 'a',
          apiKey: 'b',
          encryption_key: 'c',
          privateKey: 'd',
          secret_key: 'e',
          accessKey: 'f',
          client_secret: 'g',
          access_token: 'h',
          refresh_token: 'i',
          session_secret: 'j',
          signingKey: 'k',
        },
      },
    });
    expect(body.user).toEqual({ id: 'u1', nested: {} });
  });

  test('keeps client_id', () => {
    expect(send({ client_id: 'abc' })).toEqual({ client_id: 'abc' });
  });
});
