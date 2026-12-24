import { expect } from 'chai';
import sinon from 'sinon';
import { queryRecords, queryRecordsInBatches } from '../../src/userShared/sobjectBatch.js';

describe('sobjectBatch paginated queries', () => {
  afterEach(() => sinon.restore());

  it('returns single-page results without calling queryMore', async () => {
    const query = sinon.stub().resolves({ records: [{ Id: 'a01' }], done: true });
    const queryMore = sinon.stub();
    const records = await queryRecords({ query, queryMore } as never, 'SELECT Id FROM Account');
    expect(records).to.deep.equal([{ Id: 'a01' }]);
    expect(queryMore.notCalled).to.equal(true);
  });

  it('follows queryMore cursors across multiple pages', async () => {
    const query = sinon.stub().resolves({
      records: [{ Id: 'a01' }],
      done: false,
      nextRecordsUrl: '/cursor-1',
    });
    const queryMore = sinon.stub();
    queryMore.withArgs('/cursor-1').resolves({ records: [{ Id: 'a02' }], done: false, nextRecordsUrl: '/cursor-2' });
    queryMore.withArgs('/cursor-2').resolves({ records: [{ Id: 'a03' }], done: true });

    const records = await queryRecords({ query, queryMore } as never, 'SELECT Id FROM Account');
    expect(records).to.deep.equal([{ Id: 'a01' }, { Id: 'a02' }, { Id: 'a03' }]);
    expect(queryMore.callCount).to.equal(2);
  });

  it('rejects missing cursor, repeated cursor, and missing queryMore', async () => {
    const cases = [
      {
        conn: { query: sinon.stub().resolves({ records: [{ Id: 'a01' }], done: false }) },
        message: 'without a nextRecordsUrl cursor',
      },
      {
        conn: {
          query: sinon.stub().resolves({ records: [{ Id: 'a01' }], done: false, nextRecordsUrl: '/cursor-1' }),
          queryMore: sinon.stub().resolves({ records: [{ Id: 'a02' }], done: false, nextRecordsUrl: '/cursor-1' }),
        },
        message: 'repeated nextRecordsUrl cursor',
      },
      {
        conn: { query: sinon.stub().resolves({ records: [{ Id: 'a01' }], done: false, nextRecordsUrl: '/cursor-1' }) },
        message: 'queryMore is unavailable',
      },
    ];

    for (const { conn, message } of cases) {
      let caught: unknown;
      try {
        // eslint-disable-next-line no-await-in-loop
        await queryRecords(conn as never, 'SELECT Id FROM Account');
      } catch (error) {
        caught = error;
      }
      expect(caught).to.be.instanceOf(Error);
      expect((caught as Error).message).to.include(message);
    }
  });

  it('paginates each 200-id batch in queryRecordsInBatches', async () => {
    const ids = Array.from({ length: 201 }, (_, i) => `005-${i}`);
    const query = sinon.stub();
    query.onFirstCall().resolves({
      records: [{ Id: 'page1' }],
      done: false,
      nextRecordsUrl: '/cursor-1',
    });
    query.onSecondCall().resolves({ records: [{ Id: 'batch2' }], done: true });
    const queryMore = sinon.stub().withArgs('/cursor-1').resolves({ records: [{ Id: 'page2' }], done: true });

    const records = await queryRecordsInBatches(
      { query, queryMore } as never,
      ids,
      (batch) => `SELECT Id FROM User WHERE Id IN (${batch.map((id) => `'${id}'`).join(',')})`
    );

    expect(query.callCount).to.equal(2);
    expect(queryMore.calledOnceWithExactly('/cursor-1')).to.equal(true);
    expect(records).to.deep.equal([{ Id: 'page1' }, { Id: 'page2' }, { Id: 'batch2' }]);
  });
});
