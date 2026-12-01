/**
 * @file Subject: `src/shared/core/deploy-files.ts`, the one deploy pipeline.
 *
 * Set the junk aside and name the paths, refuse what the platform's rules
 * refuse, open and hash what is left: one sequence for both platforms. The two
 * collectors keep what is theirs (a filesystem walk on one side,
 * `webkitRelativePath` on the other), and every row below is a fact neither
 * of them can state alone.
 *
 * The sources here are synthetic on purpose. A `DeploySource` is a path, a
 * size and a `read()`, and nothing in this file needs a disk or a browser to
 * make one, which is the evidence that the seam is in the right place.
 */

import { ErrorType, type PlatformLimits, ShipError } from '@shipstatic/types';
import { describe, expect, it, vi } from 'vitest';
import {
  type DeploySource,
  processDeployFiles,
  reading,
  unreadable,
} from '../../../src/shared/core/deploy-files';
import type { DeploymentOptions } from '../../../src/shared/types';
import { FREE_PLAN_LIMITS, LIMITS_WITHOUT_BLOCKLIST } from '../../fixtures/builders';

/** The md5 of `hello` — a digest a truncated or skipped read cannot produce. */
const HELLO_MD5 = '5d41402abc4b2a76b9719d911017c592';

/** A path injection the junk filter does NOT catch, so the name rule refuses it. */
const NULL_BYTE_PATH = 'logo\0.png';

interface TrackedSource extends DeploySource {
  /** How many times the pipeline asked for this file's bytes. */
  readCount: number;
}

/**
 * A source carrying `content`, counting its reads.
 *
 * `size` defaults to the content's byte length and can be overridden — the
 * two are separable BY DESIGN, because Node fills `size` from the stat its
 * directory walk already performed and never opens a file to learn it.
 */
function src(path: string, content = 'x', size?: number): TrackedSource {
  const source: TrackedSource = {
    path,
    size: size ?? Buffer.byteLength(content),
    readCount: 0,
    read: async () => {
      source.readCount += 1;
      return new Blob([content]);
    },
  };
  return source;
}

const pathsOf = (files: Array<{ path: string }>) => files.map((f) => f.path);

/** `FREE_PLAN_LIMITS` with one cap moved, so a rule can be reached in a test. */
const limitsWith = (overrides: Partial<PlatformLimits>): PlatformLimits => ({
  ...FREE_PLAN_LIMITS,
  ...overrides,
});

/** The pipeline, over limits a test already holds. */
const prepare = (
  sources: DeploySource[],
  options: DeploymentOptions = {},
  limits: PlatformLimits = FREE_PLAN_LIMITS,
) => processDeployFiles(sources, options, async () => limits);

describe('processDeployFiles', () => {
  describe('paths', () => {
    it('strips the common directory by default', async () => {
      const result = await prepare(
        [src('dist/index.html'), src('dist/assets/app.js')],
        {},
        FREE_PLAN_LIMITS,
      );

      expect(pathsOf(result)).toEqual(['index.html', 'assets/app.js']);
    });

    it('preserves structure verbatim when pathDetect is false', async () => {
      const result = await prepare(
        [src('index.html'), src('dist/assets/app.js')],
        { pathDetect: false },
        FREE_PLAN_LIMITS,
      );

      expect(pathsOf(result)).toEqual(['index.html', 'dist/assets/app.js']);
    });

    it('keeps a site in its folder when pathDetect is false, so the refusal names that folder', async () => {
      await expect(
        prepare(
          [src('dist/index.html'), src('dist/assets/app.js')],
          { pathDetect: false },
          FREE_PLAN_LIMITS,
        ),
      ).rejects.toThrow("There's one in dist/. If that's your site, publish that folder instead.");
    });
  });

  describe('junk', () => {
    it('drops junk and keeps each survivor paired with its own source', async () => {
      // The pairing is by INDEX against the optimized paths, so a filtered
      // entry in the middle is the case that catches an off-by-one: `app.js`
      // must come back carrying `app.js`'s bytes, not the ones after it.
      const result = await prepare(
        [
          src('site/index.html', 'index'),
          src('site/.DS_Store', 'junk'),
          src('site/app.js', 'hello'),
        ],
        {},
        FREE_PLAN_LIMITS,
      );

      expect(pathsOf(result)).toEqual(['index.html', 'app.js']);
      expect(result[1].md5).toBe(HELLO_MD5);
    });

    it('never reads a file it filtered out', async () => {
      const junk = src('site/.DS_Store', 'junk');
      await prepare([src('site/index.html'), junk], {}, FREE_PLAN_LIMITS);

      expect(junk.readCount).toBe(0);
    });

    it.each([
      ['a .DS_Store', '.DS_Store'],
      ["an unpacked archive's __MACOSX", '__MACOSX/site/._index.html'],
      ['a .git folder', '.git/config'],
    ])('names a site from its own folder when %s sits beside it', async (_what, junk) => {
      // Junk beside the site's folder is what keeps that folder from being
      // stripped while it is still there, so it is set aside first.
      const result = await prepare(
        [src('site/index.html'), src('site/assets/app.js'), src(junk)],
        {},
        FREE_PLAN_LIMITS,
      );

      expect(pathsOf(result)).toEqual(['index.html', 'assets/app.js']);
    });

    it('never judges the folder a person picked, whatever its name', async () => {
      // A browser names a picked folder as the first segment of every path.
      // It is not part of the site, so its dot is no reason to drop the site.
      const result = await prepare(
        [src('.output/index.html'), src('.output/app.js'), src('.output/.DS_Store')],
        {},
        FREE_PLAN_LIMITS,
      );

      expect(pathsOf(result)).toEqual(['index.html', 'app.js']);
    });

    it('sets junk aside when pathDetect is false, and strips nothing', async () => {
      const result = await prepare(
        [src('index.html'), src('site/app.js'), src('site/.DS_Store')],
        { pathDetect: false },
        FREE_PLAN_LIMITS,
      );

      expect(pathsOf(result)).toEqual(['index.html', 'site/app.js']);
    });

    it('refuses a file whose name is too long, in words: it is not junk', async () => {
      const long = `${'a'.repeat(256)}.js`;
      await expect(prepare([src('index.html'), src(long)], {}, FREE_PLAN_LIMITS)).rejects.toThrow(
        `File "${long}" can't be published`,
      );
    });

    it('refuses a deploy that is all junk: there is nothing left to publish', async () => {
      await expect(
        prepare([src('.DS_Store'), src('.git/config')], {}, FREE_PLAN_LIMITS),
      ).rejects.toThrow('There are no files to publish.');
    });
  });

  describe('reading is earned', () => {
    it('skips a zero-size file without opening it', async () => {
      const empty = src('empty.txt', '');
      const result = await prepare([src('index.html'), empty], {}, FREE_PLAN_LIMITS);

      expect(pathsOf(result)).toEqual(['index.html']);
      expect(empty.readCount).toBe(0);
    });

    it('trusts the SOURCE for size, which is what keeps the skip free', async () => {
      // Node reports size from the stat its walk already performed. A pipeline
      // that learned size by reading would have opened this file to discover
      // it was empty — the exact cost the seam exists to avoid.
      const lying = src('claims-empty.txt', 'real bytes', 0);
      const result = await prepare([src('index.html'), lying], {}, FREE_PLAN_LIMITS);

      expect(pathsOf(result)).toEqual(['index.html']);
      expect(lying.readCount).toBe(0);
    });

    it('reads nothing when a file is refused', async () => {
      // Every rule runs before any I/O, on the strength of the path and size
      // alone, so the files before the refused one are not read either.
      const sources = [src('index.html'), src(NULL_BYTE_PATH), src('c.txt'), src('d.txt')];
      await expect(prepare(sources, {}, FREE_PLAN_LIMITS)).rejects.toThrow(
        'contains unsafe characters',
      );

      expect(sources.map((s) => s.readCount)).toEqual([0, 0, 0, 0]);
    });

    it('reads nothing when the deployment as a whole is refused', async () => {
      // No home page is known from the paths alone, so a large folder without
      // one is refused before a single file is opened.
      const sources = [src('a.txt'), src('b.txt'), src('c.txt')];
      await expect(prepare(sources, {}, FREE_PLAN_LIMITS)).rejects.toThrow(
        "There's no index.html at the top of your site.",
      );

      expect(sources.map((s) => s.readCount)).toEqual([0, 0, 0]);
    });

    it('reads exactly once per file it keeps', async () => {
      const sources = [src('index.html'), src('b.txt')];
      await prepare(sources, {}, FREE_PLAN_LIMITS);

      expect(sources.map((s) => s.readCount)).toEqual([1, 1]);
    });
  });

  describe('the platform rules', () => {
    it('refuses a path injection by the name rule, naming the file', async () => {
      await expect(
        prepare([src('index.html'), src(NULL_BYTE_PATH)], {}, FREE_PLAN_LIMITS),
      ).rejects.toThrow(`File name "${NULL_BYTE_PATH}" contains unsafe characters.`);
    });

    it('lets the junk filter reach traversal segments first', async () => {
      // A `..` segment is dot-prefixed, so the junk filter drops it before the
      // rules see it: it is not published, rather than refused.
      const result = await prepare(
        [src('dist/index.html'), src('dist/../../escape.txt')],
        {},
        FREE_PLAN_LIMITS,
      );

      expect(pathsOf(result)).toEqual(['index.html']);
    });

    it('refuses an extension the DELIVERED list names', async () => {
      await expect(prepare([src('virus.exe')], {}, FREE_PLAN_LIMITS)).rejects.toThrow(
        'File "virus.exe" has an extension that is not allowed.',
      );
    });

    it('checks no extension when the API sent no list — fail open, never guess', async () => {
      const result = await prepare(
        [src('index.html'), src('virus.exe')],
        {},
        LIMITS_WITHOUT_BLOCKLIST,
      );

      expect(pathsOf(result)).toEqual(['index.html', 'virus.exe']);
    });

    it('refuses a file over maxFileSize', async () => {
      await expect(
        prepare([src('big.txt', 'aaaa')], {}, limitsWith({ maxFileSize: 3 })),
      ).rejects.toThrow('File "big.txt" is too large.');
    });

    it('refuses a cumulative size over maxTotalSize, accumulating across files', async () => {
      // Neither file breaks the per-file cap; together they break the total.
      // `totalSize` INCLUDES the file being judged, which is the arithmetic
      // the rule relies on and the reason it is the pipeline that accumulates.
      await expect(
        prepare([src('a.txt', 'aa'), src('b.txt', 'aa')], {}, limitsWith({ maxTotalSize: 3 })),
      ).rejects.toThrow('Files add up to');
    });

    it('counts the file cap over RESULTS, not candidates', async () => {
      // Empty files were skipped, so they are not files this deploy will send
      // and must not push it over the cap.
      const result = await prepare(
        [src('index.html'), src('empty.txt', ''), src('b.txt')],
        {},
        limitsWith({ maxFilesCount: 2 }),
      );

      expect(pathsOf(result)).toEqual(['index.html', 'b.txt']);
    });

    it('refuses more results than maxFilesCount', async () => {
      await expect(
        prepare([src('a.txt'), src('b.txt'), src('c.txt')], {}, limitsWith({ maxFilesCount: 2 })),
      ).rejects.toThrow('Too many files (3). Maximum 2 files allowed. Upgrade to Pro for more.');
    });
  });

  describe('server-processed uploads (build / prerender)', () => {
    // `build` and `prerender` upload SOURCE files for the build service to
    // compile. The deploy rules describe its OUTPUT, so this pipeline applies
    // none of them — and the unbuilt refusal would reject exactly the input
    // the flags exist to accept.
    it.each([{ build: true }, { prerender: true }])(
      'keeps an unbuilt project under %o',
      async (flags) => {
        const result = await prepare(
          [src('src/index.js'), src('package.json')],
          flags,
          FREE_PLAN_LIMITS,
        );

        expect(pathsOf(result)).toEqual(['src/index.js', 'package.json']);
      },
    );

    it('still refuses an unbuilt project on the ordinary deploy path', async () => {
      await expect(
        prepare([src('src/index.js'), src('package.json')], {}, FREE_PLAN_LIMITS),
      ).rejects.toThrow(
        'File "package.json" belongs to a project that isn\'t built yet. Build it, then publish the folder the build makes, like dist.',
      );
    });

    it('reads the limits once for a site, and never for a source', async () => {
      const readLimits = vi.fn(async () => FREE_PLAN_LIMITS);

      await processDeployFiles([src('index.html')], {}, readLimits);
      expect(readLimits).toHaveBeenCalledTimes(1);

      await processDeployFiles([src('package.json')], { build: true }, readLimits);
      expect(readLimits).toHaveBeenCalledTimes(1);
    });

    it('applies no deploy rule, whatever the limits say', async () => {
      const result = await prepare(
        [src('virus.exe'), src('huge.txt', 'aaaaaaaaaa')],
        { build: true },
        limitsWith({ maxFileSize: 3, maxFilesCount: 1 }),
      );

      expect(pathsOf(result)).toEqual(['virus.exe', 'huge.txt']);
    });

    it('carries the source as it was given: dot files and empty files included', async () => {
      // Which files a project holds is decided before this pipeline (drop's
      // `projectSource`), so nothing here may take one away: a build reads
      // its dot files and imports its empty ones.
      const result = await prepare(
        [
          src('package.json', '{}'),
          src('.npmrc', 'legacy-peer-deps=true'),
          src('.vitepress/config.mts', 'export default {}'),
          src('.yarnrc.yml', 'nodeLinker: node-modules'),
          src('src/App.css', ''),
        ],
        { build: true },
        FREE_PLAN_LIMITS,
      );

      expect(pathsOf(result)).toEqual([
        'package.json',
        '.npmrc',
        '.vitepress/config.mts',
        '.yarnrc.yml',
        'src/App.css',
      ]);
      const empty = result.find((f) => f.path === 'src/App.css');
      expect(empty?.size).toBe(0);
      expect(empty?.md5).toBe('d41d8cd98f00b204e9800998ecf8427e');
    });

    it('still filters junk and skips empties on the ordinary deploy path', async () => {
      const empty = src('empty.txt', '');
      const result = await prepare(
        [src('index.html', 'hello'), src('.DS_Store'), src('.env'), empty],
        {},
        FREE_PLAN_LIMITS,
      );

      expect(pathsOf(result)).toEqual(['index.html']);
      expect(empty.readCount).toBe(0);
    });

    it('still hashes what it keeps', async () => {
      const result = await prepare(
        [src('index.html', 'hello')],
        { prerender: true },
        FREE_PLAN_LIMITS,
      );

      expect(result[0].md5).toBe(HELLO_MD5);
    });
  });

  describe('the StaticFile it produces', () => {
    it('carries the deploy path, the size, the bytes and a real digest', async () => {
      const [file] = await prepare([src('dist/index.html', 'hello')], {}, FREE_PLAN_LIMITS);

      expect(file).toMatchObject({ path: 'index.html', size: 5, md5: HELLO_MD5 });
      expect(await file.content.text()).toBe('hello');
    });

    it('declares the size of the content it opened, whatever the source stated', async () => {
      // A file can change between the walk and the open. What the manifest
      // states must be what the body carries.
      const [file] = await prepare([src('index.html', 'hello', 3)], {}, FREE_PLAN_LIMITS);

      expect(file).toMatchObject({ size: 5, md5: HELLO_MD5 });
    });

    it('refuses no sources at all', async () => {
      await expect(prepare([], {}, FREE_PLAN_LIMITS)).rejects.toThrow(
        'There are no files to publish.',
      );
    });

    it('refuses a deploy with no index.html at its root', async () => {
      await expect(
        prepare([src('about.html'), src('app.js')], {}, FREE_PLAN_LIMITS),
      ).rejects.toThrow(
        "There's no index.html at the top of your site. It's the page visitors see first, so your site needs one.",
      );
    });

    it('says an empty index.html is empty, never missing: it is sent, and never published', async () => {
      await expect(
        prepare([src('index.html', ''), src('app.js')], {}, FREE_PLAN_LIMITS),
      ).rejects.toThrow(
        "The index.html at the top of your site is empty. It's the page visitors see first, so it needs content.",
      );
    });
  });

  describe('a file that cannot be read', () => {
    const unreadableWhen = (path: string, read: DeploySource['read']): DeploySource => ({
      path,
      size: 5,
      read,
    });
    const deploy = (broken: DeploySource) =>
      prepare([src('site/index.html'), broken], {}, FREE_PLAN_LIMITS);

    it('is named when it cannot be opened', async () => {
      const broken = unreadableWhen('site/app.js', async () => {
        throw new Error('ENOENT');
      });

      await expect(deploy(broken)).rejects.toMatchObject({
        type: ErrorType.File,
        message: `We couldn't read "site/app.js". Make sure it's on this computer, then try again.`,
        details: { filePath: 'site/app.js' },
      });
    });

    it('is named when its bytes cannot be read while they are hashed', async () => {
      // What a runtime answers for a file that changed or went away after it
      // was opened: the open succeeds and the read rejects.
      const changed = new Blob(['hello']);
      changed.slice = () => {
        throw new DOMException('The blob could not be read', 'NotReadableError');
      };

      await expect(
        deploy(unreadableWhen('site/app.js', async () => changed)),
      ).rejects.toMatchObject({ type: ErrorType.File, details: { filePath: 'site/app.js' } });
    });

    it("keeps a refusal the source made in the platform's own words", async () => {
      const refused = unreadableWhen('site/link', async () => {
        throw ShipError.file('"site/link" is a link.');
      });

      await expect(deploy(refused)).rejects.toThrow('"site/link" is a link.');
    });

    it('is never opened when it is junk, so what it would refuse is never said', async () => {
      const refused = unreadableWhen('site/.venv/bin/python', async () => {
        throw ShipError.file('never said');
      });

      expect(pathsOf(await deploy(refused))).toEqual(['index.html']);
    });
  });

  describe('the root ship.json', () => {
    // Syntax only, by design: the schema changes on the server, so anything
    // judged here beyond "it parses, and it is an object" could refuse a
    // config a newer platform accepts. The syntax cases live with the rule
    // in `@shipstatic/types`; these rows hold which file is read, and when.
    const deploy = (path: string, config: string, options = {}) =>
      prepare([src('index.html'), src(path, config)], options, FREE_PLAN_LIMITS);

    it('passes a well-formed config, keys it does not know included', async () => {
      expect(pathsOf(await deploy('ship.json', '{"inventedLater":{"a":1}}'))).toEqual([
        'index.html',
        'ship.json',
      ]);
    });

    it.each([
      ['text that does not parse', '{"redirects":[],}'],
      ['JSON that is not an object', '[]'],
    ])('refuses %s as a Validation error, the type the server uses', async (_case, config) => {
      await expect(deploy('ship.json', config)).rejects.toMatchObject({
        type: ErrorType.Validation,
      });
    });

    it('reads only the one at the deploy root: anywhere else it is an ordinary file', async () => {
      expect(pathsOf(await deploy('config/ship.json', '{ not json'))).toEqual([
        'index.html',
        'config/ship.json',
      ]);
    });

    it('judges the path as published: a config in the folder a person picked is at the root', async () => {
      await expect(
        prepare(
          [src('dist/index.html'), src('dist/ship.json', '{ not json')],
          {},
          FREE_PLAN_LIMITS,
        ),
      ).rejects.toMatchObject({ type: ErrorType.Validation });
    });

    it("checks a project's too", async () => {
      await expect(deploy('ship.json', '{ not json', { build: true })).rejects.toMatchObject({
        type: ErrorType.Validation,
      });
    });
  });
});

describe('reading', () => {
  it('answers what the read answers', async () => {
    await expect(reading('a.txt', async () => 7)).resolves.toBe(7);
  });

  it('names what could not be read, as a File error with no status', async () => {
    const denied = new Error('EACCES');
    const failed = reading('dist/a.txt', async () => {
      throw denied;
    });

    // The sentence is one for every reason a read fails, so the reason
    // itself is the cause, and stays off the wire.
    await expect(failed).rejects.toMatchObject({
      type: ErrorType.File,
      status: undefined,
      message: unreadable('dist/a.txt'),
      details: { filePath: 'dist/a.txt' },
      cause: denied,
    });
    const error = await failed.catch((e: ShipError) => e);
    expect(error.details).toEqual({ filePath: 'dist/a.txt' });
    expect(JSON.stringify(error.toResponse())).not.toContain('EACCES');
  });

  it('says the sentence drop shows for the same thing', () => {
    expect(unreadable('dist/a.txt')).toBe(
      `We couldn't read "dist/a.txt". Make sure it's on this computer, then try again.`,
    );
  });
});
