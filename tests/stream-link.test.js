import { isAllowedStreamTarget, isAllowedStreamUrl } from '../server/lib/download-utils.js';

// The token is sent only to api.soundcloud.com stream paths; anything else
// SoundCloud might hand back is either a CDN link (returned as is) or refused.
describe('isAllowedStreamUrl', () => {
  test.each([
    'https://api.soundcloud.com/tracks/123/stream',
    'https://api.soundcloud.com/tracks/123/streams/http_mp3_128_url',
    'https://api.soundcloud.com/tracks/soundcloud:tracks:123/streams/hls',
    'https://api.soundcloud.com/tracks/soundcloud%3Atracks%3A123/stream',
    'https://api.soundcloud.com/tracks/soundcloud:tracks:301161119/streams/3e3140eb-f3ac-4fb7-b8ea-dbe2e331e03c/hls',
  ])('accepts %s', (url) => expect(isAllowedStreamUrl(url)).toBe(true));

  test.each([
    'http://api.soundcloud.com/tracks/123/stream',
    'https://evil.example.com/tracks/123/stream',
    'https://api.soundcloud.com.evil.example/tracks/123/stream',
    'https://api.soundcloud.com/me',
    'https://api.soundcloud.com/tracks/123/download',
    'https://api.soundcloud.com/tracks/123/streams/../../me',
    '',
    null,
  ])('refuses %s', (url) => expect(isAllowedStreamUrl(url)).toBe(false));
});

describe('isAllowedStreamTarget', () => {
  test.each([
    'https://cf-hls-media.sndcdn.com/playlist/1.128.mp3/playlist.m3u8?Policy=x',
    'https://playback.media-streaming.soundcloud.cloud/1/aac_160k/u/playlist.m3u8?expires=1',
  ])('accepts %s', (url) => expect(isAllowedStreamTarget(url)).toBe(true));

  test.each([
    'http://playback.media-streaming.soundcloud.cloud/1/playlist.m3u8',
    'https://playback.media-streaming.soundcloud.cloud.evil.example/1',
    'https://other.soundcloud.cloud/1',
    null,
  ])('refuses %s', (url) => expect(isAllowedStreamTarget(url)).toBe(false));
});
