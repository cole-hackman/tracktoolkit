import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

// docs/plans/growth/traffic.kql is pasted into Log Analytics, so nothing here
// runs it. These hold its list of public pages to the site's own, and its
// output to counts.

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('docs/plans/growth/traffic.kql', () => {
  const kql = readFileSync(join(root, 'docs/plans/growth/traffic.kql'), 'utf8');
  const read = (file) => readFileSync(join(root, 'frontend-UI/src/lib', file), 'utf8');
  const slugs = (file) => [...read(file).matchAll(/^\s+slug: "([a-z0-9-]+)",$/gm)].map((m) => m[1]);

  test('every public path list names every tool page and guide', () => {
    const expected = [
      '/', '/about/', '/faq/', '/login/', '/privacy/', '/terms/', '/accessibility/', '/tools/', '/guides/',
      ...slugs('tool-pages.ts').map((s) => `/tools/${s}/`),
      ...slugs('guides.ts').map((s) => `/guides/${s}/`),
    ].sort();
    const lists = [...kql.matchAll(/let public_paths = dynamic\(\[([\s\S]*?)\]\);/g)];
    expect(lists.length).toBe(3);
    for (const [, body] of lists) {
      expect([...body.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort()).toEqual(expected);
    }
  });

  test('no query outputs an address, a user agent or a whole query string', () => {
    const outputs = kql.split('\n').filter((line) => /^\| (summarize|project|extend|order)/.test(line));
    expect(outputs.join('\n')).not.toMatch(/\b(CIp|Cookie|CsUsername)\b/);
    expect(kql.match(/summarize[^\n]*\b(UserAgent|CsUriQuery|CIp)\b/)).toBeNull();
    expect(kql.match(/\bby [^\n]*\b(UserAgent|CsUriQuery|CIp|Referer)\b/)).toBeNull();
  });
});
