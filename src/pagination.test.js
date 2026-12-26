import assert from 'node:assert/strict';
import {once} from 'node:events';
import {test} from 'node:test';
import createClient from './index.js';

function page(id, token) {
  return new Response(`<OAI-PMH><ListRecords>
    <record><header status="deleted">
      <identifier>${id}</identifier><datestamp>2026-01-01</datestamp>
    </header></record>
    ${token}
  </ListRecords></OAI-PMH>`);
}

test('Follow a text-only resumption token and stop at an empty token with attributes', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', url => {
    requests.push(new URL(url).searchParams.get('resumptionToken'));
    assert.ok(requests.length <= 2, 'The client restarted the harvest');
    return requests.length === 1
      ? page('first', '<resumptionToken>next</resumptionToken>')
      : page('second', '<resumptionToken cursor="1" completeListSize="2"/>');
  });
  const client = createClient({url: 'https://example.org/oai', metadataPrefix: 'marc'});
  const records = [];
  const stream = client.listRecords().on('record', record => records.push(record.header.identifier));
  await once(stream, 'end');
  assert.deepEqual(requests, [null, 'next']);
  assert.deepEqual(records, ['first', 'second']);
});

test('Return no next token for an empty final token with a cursor', async t => {
  t.mock.method(globalThis, 'fetch', () => page('last', '<resumptionToken cursor="1"/>'));
  const client = createClient({url: 'https://example.org/oai', metadataPrefix: 'marc', retrieveAll: false});
  const [token] = await once(client.listRecords({resumptionToken: {token: 'next'}}), 'end');
  assert.equal(token, undefined);
});

for (const attributes of ['', ' cursor="1"']) {
  test(`Stop at an indented final <resumptionToken${attributes}> without trimming the preceding token`, async t => {
    const requests = [];
    t.mock.method(globalThis, 'fetch', url => {
      requests.push(new URL(url).searchParams.get('resumptionToken'));
      assert.ok(requests.length <= 2, 'Unexpected request after the final page');
      return requests.length === 1
        ? page('first', '<resumptionToken> next page </resumptionToken>')
        : page('last', `<resumptionToken${attributes}>\n    </resumptionToken>`);
    });
    const client = createClient({url: 'https://example.org/oai', metadataPrefix: 'marc'});
    await once(client.listRecords(), 'end');
    assert.deepEqual(requests, [null, ' next page ']);
  });
}
