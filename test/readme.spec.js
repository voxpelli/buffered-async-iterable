import { readFile } from 'node:fs/promises';

import chai from 'chai';

chai.should();

// test/README.md maps each contract to spec titles as `file.spec.js: title`
// references. A reference whose file or title no longer exists is a stale
// map entry: rename a spec and the map in the same commit.
describe('test/README.md contract map', () => {
  it('names only spec titles that exist', async () => {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- this file's own sibling
    const readme = await readFile(new URL('README.md', import.meta.url), 'utf8');
    const references = [...readme.matchAll(/`([\w-]+\.spec\.js): ([^`]+)`/g)];

    references.length.should.be.above(50);

    /** @type {Map<string, string[]>} */
    const titleLines = new Map();
    /** @type {string[]} */
    const missing = [];
    for (const [, file, fragment] of references) {
      if (!file || !fragment) continue;
      let lines = titleLines.get(file);
      if (!lines) {
        let source = '';
        try {
          // eslint-disable-next-line security/detect-non-literal-fs-filename -- a spec file named by the map
          source = await readFile(new URL(file, import.meta.url), 'utf8');
        } catch {
          // A missing file leaves no title lines: every reference to it is reported.
        }
        lines = source.split('\n').filter(line => /\b(?:it|describe)\(/.test(line));
        titleLines.set(file, lines);
      }
      if (!lines.some(line => line.includes(fragment))) missing.push(`${file}: ${fragment}`);
    }

    missing.should.deep.equal([]);
  });
});
