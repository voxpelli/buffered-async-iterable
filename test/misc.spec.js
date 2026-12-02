import chai from 'chai';

import { arrayDeleteLastInPlace } from '../lib/misc.js';

chai.should();

// Ordered mode's rotation leave. An ordered rotation holds several entries
// when a callback hands the source back as its result and newer fan-outs join
// above it; the leaves seen from index.js pop, shift, and drop the last of two
// occurrences (test/return.spec.js). The splice branch is covered only here.
describe('arrayDeleteLastInPlace()', () => {
  const a = { id: 'a' };
  const b = { id: 'b' };
  const c = { id: 'c' };

  it('leaves the list unchanged and returns -1 when the value is absent', () => {
    const list = [a, b];
    arrayDeleteLastInPlace(list, c).should.equal(-1);
    list.should.have.ordered.members([a, b]);
  });

  it('pops the last element', () => {
    const list = [a, b];
    arrayDeleteLastInPlace(list, b).should.equal(1);
    list.should.have.ordered.members([a]);
  });

  it('shifts the first element of a longer list', () => {
    const list = [a, b];
    arrayDeleteLastInPlace(list, a).should.equal(0);
    list.should.have.ordered.members([b]);
  });

  it('splices an element between the ends', () => {
    const list = [a, b, c];
    arrayDeleteLastInPlace(list, b).should.equal(1);
    list.should.have.ordered.members([a, c]);
  });

  it('removes the last occurrence of a duplicated value', () => {
    const list = [a, b, a];
    arrayDeleteLastInPlace(list, a).should.equal(2);
    list.should.have.ordered.members([a, b]);
  });

  it('removes the last occurrence when it sits between the ends', () => {
    const list = [a, b, a, c];
    arrayDeleteLastInPlace(list, a).should.equal(2);
    list.should.have.ordered.members([a, b, c]);
  });

  it('empties a single-element list', () => {
    const list = [a];
    arrayDeleteLastInPlace(list, a).should.equal(0);
    list.should.be.empty;
  });
});
