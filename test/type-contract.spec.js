import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  copyFile,
  mkdtemp,
  rm,
  writeFile,
} from 'node:fs/promises';

import chai from 'chai';
import ts from 'typescript';

import {
  bufferedAsyncMap,
  mergeIterables,
} from '../index.js';

chai.should();

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

const FIXTURES = ['options-contract.ts', 'input-contract.ts'];

/**
 * @param {readonly import('typescript').Diagnostic[]} diagnostics
 * @returns {string[]}
 */
const formatDiagnostics = (diagnostics) => diagnostics.map(d => ts.formatDiagnostic(d, {
  getCanonicalFileName: (fileName) => fileName,
  getCurrentDirectory: () => repoRoot,
  getNewLine: () => '\n',
}).trim());

/**
 * Returns a structurally typed thenable, not a Promise.
 *
 * @type {(n: number) => PromiseLike<number>}
 */
const thenableCallback = (n) => ({
  // eslint-disable-next-line unicorn/no-thenable, promise/prefer-await-to-then -- a bare thenable is the shape under test
  then: (onFulfilled) => Promise.resolve(n * 2).then(onFulfilled),
});

/**
 * @template V
 * @param {AsyncIterable<V>} iterable
 * @returns {Promise<V[]>}
 */
const drainSorted = async (iterable) => {
  const values = [];
  for await (const value of iterable) values.push(value);
  return values.toSorted();
};

describe('type-level contracts', () => {
  // The BufferedAsyncIterableIterator typedef deliberately does NOT extend
  // AsyncIterableIterator (an intersection would leak the lib's any-typed
  // method signatures); its structural assignability was previously a
  // comment-only claim. The @type-annotated assignments below turn it into
  // a compile-time gate: if a TypeScript lib upgrade ever tightens the
  // iterator types in a way that breaks the assignability, `npm run check`
  // fails here instead of downstream consumers finding out.
  it('returned iterators are assignable to AsyncIterableIterator', async () => {
    /** @type {AsyncIterableIterator<number>} */
    const mapped = bufferedAsyncMap([1, 2], async (n) => n);

    /** @type {AsyncIterableIterator<number>} */
    const merged = mergeIterables([[1, 2]]);

    // Runtime sanity on the same contract: the members the typedef promises
    // are actually there. (Optional-chained reads — through the
    // AsyncIterableIterator view, return/throw are optional members.)
    mapped.next.should.be.a('function');
    chai.expect(mapped.return).to.be.a('function');
    chai.expect(mapped.throw).to.be.a('function');
    // @ts-ignore — Symbol.asyncDispose is not part of AsyncIterableIterator
    chai.expect(mapped[Symbol.asyncDispose]).to.be.a('function');

    await mapped.return?.();
    await merged.return?.();
  });

  // Compile-time gates for what the runtime already accepts: `npm run check`
  // fails here if the declared input / callback types narrow again.
  it('mergeIterables accepts readonly arrays and const tuples', async () => {
    /** @type {ReadonlyArray<ReadonlyArray<number>>} */
    const readonlyInput = [[1, 2], [3]];
    const tuple = /** @type {const} */ ([[1, 2], [3]]);

    /** @type {AsyncIterableIterator<number>} */
    const fromReadonly = mergeIterables(readonlyInput);
    /** @type {AsyncIterableIterator<1 | 2 | 3>} */
    const fromTuple = mergeIterables(tuple);

    const seen = [];
    for await (const value of fromReadonly) seen.push(value);
    for await (const value of fromTuple) seen.push(value);
    seen.toSorted().should.deep.equal([1, 1, 2, 2, 3, 3]);
  });

  it('callbacks may return a plain value, a promise or an async iterable', async () => {
    /** @type {AsyncIterableIterator<number>} */
    const fromPlain = bufferedAsyncMap([1, 2], (n) => n * 2);
    /** @type {AsyncIterableIterator<number>} */
    const fromAsync = bufferedAsyncMap([1, 2], async (n) => n * 2);
    /** @type {AsyncIterableIterator<string>} */
    const fromGenerator = bufferedAsyncMap([1, 2], async function * (n) { yield String(n); });

    // A structurally typed thenable is awaited at runtime, so it must
    // unwrap in the types too — not be yielded as PromiseLike<number>.
    /** @type {AsyncIterableIterator<number>} */
    const fromThenable = bufferedAsyncMap([1, 2], thenableCallback);
    /** @type {typeof bufferedAsyncMap<number, Promise<number>>} */
    const mapWithExplicitResult = bufferedAsyncMap;
    // Explicit result generics name the callback's raw result. The public
    // yield type is still the fulfillment value, matching runtime await.
    /** @type {AsyncIterableIterator<number>} */
    const fromExplicitThenable = mapWithExplicitResult([1, 2], (n) => Promise.resolve(n * 2));

    // Per iterator and without coercion, so a number yielded as '4' fails.
    const [thenableValues, explicitValues, syncValues, asyncValues, generatorValues] = await Promise.all([
      drainSorted(fromThenable),
      drainSorted(fromExplicitThenable),
      drainSorted(fromPlain),
      drainSorted(fromAsync),
      drainSorted(fromGenerator),
    ]);
    thenableValues.should.deep.equal([2, 4]);
    // Keep the explicit generic path runtime-pinned too; the compile-time
    // assignment above is the finding 12 regression gate.
    explicitValues.should.deep.equal([2, 4]);
    syncValues.should.deep.equal([2, 4]);
    asyncValues.should.deep.equal([2, 4]);
    generatorValues.should.deep.equal(['1', '2']);
  });

  // The options union is only worth anything as it reaches consumers: in the
  // EMITTED index.d.ts, compiled under both settings of
  // exactOptionalPropertyTypes (which changes what `?: T | undefined` and
  // `?: undefined` accept). test/fixtures/options-contract.ts (and
  // input-contract.ts, for the function input) hold the accept
  // cases and the @ts-expect-error reject cases; zero diagnostics means every
  // accept compiled and every reject was a compile error. Emitted into a temp
  // dir, never the worktree: `npm run check` deletes stray *.d.ts in parallel,
  // and an index.d.ts beside index.js would change how the specs resolve it.
  describe('emitted declarations', function () {
    this.timeout(120_000);

    /** @type {string} */
    let outDir;

    before(async () => {
      outDir = await mkdtemp(path.join(tmpdir(), 'buffered-async-iterable-dts-'));

      const parsed = ts.getParsedCommandLineOfConfigFile(
        path.join(repoRoot, 'declaration.tsconfig.json'),
        { outDir, declarationMap: false },
        {
          ...ts.sys,
          onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
            throw new Error(formatDiagnostics([diagnostic]).join('\n'));
          },
        }
      );
      if (!parsed) throw new Error('declaration.tsconfig.json did not parse');

      const emitted = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options }).emit();
      formatDiagnostics(emitted.diagnostics).should.deep.equal([]);

      for (const fixture of FIXTURES) {
        await copyFile(path.join(repoRoot, 'test/fixtures', fixture), path.join(outDir, fixture));
      }
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- a mkdtemp() directory of our own
      await writeFile(path.join(outDir, 'package.json'), '{ "type": "module" }\n');
    });

    after(async () => {
      await rm(outDir, { recursive: true, force: true });
    });

    for (const exactOptionalPropertyTypes of [false, true]) {
      it(`types the options and the input as documented (exactOptionalPropertyTypes: ${exactOptionalPropertyTypes})`, () => {
        const program = ts.createProgram(FIXTURES.map(fixture => path.join(outDir, fixture)), {
          exactOptionalPropertyTypes,
          lib: ['lib.es2023.d.ts', 'lib.esnext.disposable.d.ts'],
          module: ts.ModuleKind.NodeNext,
          moduleResolution: ts.ModuleResolutionKind.NodeNext,
          noEmit: true,
          strict: true,
          target: ts.ScriptTarget.ES2022,
          typeRoots: [path.join(repoRoot, 'node_modules/@types')],
          types: ['node'],
        });

        formatDiagnostics(ts.getPreEmitDiagnostics(program)).should.deep.equal([]);
      });
    }
  });
});
