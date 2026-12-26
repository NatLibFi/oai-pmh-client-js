import moment from 'moment';
import httpStatus from 'http-status';
import {EventEmitter} from 'events';
import {Parser as XMLParser, Builder as XMLBuilder} from 'xml2js';
import createDebugLogger from 'debug';
import {MARCXML} from '@natlibfi/marc-record-serializers';
import {createLogger} from '@natlibfi/melinda-backend-commons';

const logger = createLogger();

export const errors = {
  badArgument: 'badArgument',
  badResumptionToken: 'badResumptionToken',
  badVerb: 'badVerb',
  cannotDisseminateFormat: 'cannotDisseminateFormat',
  idDoesNotExist: 'idDoesNotExist',
  noRecordsMatch: 'noRecordsMatch',
  noMetadataFormats: 'noMetadataFormats',
  noSetHierarchy: 'noSetHierarchy'
};

export const metadataFormats = {
  object: 'object',
  string: 'string',
  marcJson: 'marcJson'
};

export class OaiPmhError extends Error {
  constructor(code, ...args) {
    super(args);
    this.code = code;
  }
}

// eslint-disable-next-line max-lines-per-function
export default ({
  url: baseUrl,
  apiKey = false,
  apiKeyHeader = false,
  metadataPrefix: metadataPrefixDefault,
  set: setDefault,
  metadataFormat = metadataFormats.string,
  retrieveAll = true,
  filterDeleted = false,
  filterIsbnless = false,
  filterComponentRecords = false
}) => {
  const debug = createDebugLogger('@natlibfi/oai-pmh-client');
  const debugData = debug.extend('data');
  const formatMetadata = createFormatter();

  class Emitter extends EventEmitter {
    constructor(...args) {
      super(args);
    }
  }

  return {listRecords, verbQuery};

  async function verbQuery(verb = 'Identify') {
    const url = `${baseUrl}?verb=${verb}`;
    debug(`Sending request: ${url.toString()}`);
    const response = await doFetch(url);
    debugData(response);
    return response;
  }

  // eslint-disable-next-line max-lines-per-function
  function listRecords({resumptionToken = {}, metadataPrefix: metadataPrefixArg, set: setArg} = {resumptionToken: {}}) {
    debug(`List records`);
    debug(`ResumptionToken: ${JSON.stringify(resumptionToken)}`);
    debug(`MetadataPrefix: ${metadataPrefixArg}`);
    debug(`Set: ${setArg}`);
    const metadataPrefix = metadataPrefixArg || metadataPrefixDefault;
    const set = setArg || setDefault;
    const emitter = new Emitter();

    iterate(resumptionToken);
    return emitter;

    // eslint-disable-next-line max-lines-per-function
    async function iterate({token, urlEncodeResumptionToken = false}, iteration = 1) {
      try {
        if (token) {
          await processRequest({verb: 'ListRecords', resumptionToken: token, urlEncodeResumptionToken}, iteration);
          return;
        }

        await processRequest({verb: 'ListRecords', metadataPrefix, set}, iteration);
      } catch (err) {
        return emitter.emit('error', err);
      }

      // eslint-disable-next-line max-lines-per-function
      async function processRequest(parameters, iteration) {
        const url = generateUrl(baseUrl, parameters);
        logger.info(`Sending query request: ${url.toString()}`);
        const response = await doFetch(url);

        if (response.status === httpStatus.OK) {
          const responseText = await response.text();

          emitter.emit('oaiPmhResponse', {responseText, iteration});

          const {records, error, resumptionToken} = await parsePayload(responseText);

          if (error) {
            throw new OaiPmhError(error);
          }

          await emitRecords(records);

          const next = formatResumptionToken(resumptionToken, urlEncodeResumptionToken);
          if (next) {
            if (retrieveAll) {
              return iterate(next, iteration + 1);
            }

            return emitter.emit('end', next);
          }

          return emitter.emit('end');
        }

        throw new Error(`Unexpected response ${response.status}: ${await response.text()}`);

        function generateUrl(baseUrl, params) {
          const {urlEncodeResumptionToken} = params;
          params.urlEncodeResumptionToken = undefined;
          const formatted = Object.entries(params)
            .filter(([, value]) => value)
            .reduce((acc, [key, value]) => {
              if (key !== 'resumptionToken' || urlEncodeResumptionToken) {
                return {...acc, [key]: encodeURIComponent(value)};
              }

              return {...acc, [key]: value};
            }, {});
          const searchParams = new URLSearchParams(formatted);
          return `${baseUrl}?${searchParams.toString()}`;
        }

        function formatResumptionToken(value, urlEncodeResumptionToken) {
          // xml2js returns a string without attributes and an object with them.
          const token = typeof value === 'string' ? value : value?._;
          // Treat XML indentation alone as empty, as xml2js does with attributes.
          // Otherwise pass the opaque token through unchanged, including spaces.
          if (!token || (/^[ \t\r\n]+$/u).test(token)) {
            return undefined;
          }

          const {expirationDate, cursor} = value.$ || {};
          return {
            token,
            expirationDate: expirationDate ? moment(expirationDate) : undefined,
            cursor: cursor === undefined ? undefined : Number(cursor),
            urlEncodeResumptionToken: Boolean(urlEncodeResumptionToken)
          };
        }

        async function parsePayload(responseText) {
          const payload = await parse(responseText);
          const {error} = payload['OAI-PMH'];

          if (error) {
            return {error: error[0].$.code};
          }

          const {
            'OAI-PMH': {
              ListRecords: [{record: records, resumptionToken}]
            }
          } = payload;

          return {records, resumptionToken: resumptionToken?.[0]};

          function parse(responseText) {
            return new Promise((resolve, reject) => {
              new XMLParser().parseString(responseText, (err, obj) => {
                if (err) {
                  return reject(new Error(`Error parsing XML: ${err}, input: ${responseText}`));
                }
                return resolve(obj);
              });
            });
          }
        }

        async function emitRecords(records) {
          const [record, ...rest] = records;

          if (record) {
            const formatted = formatRecord();

            if (isDeleted(formatted.header)) {
              if (filterDeleted) {
                debug('Filtering deleted record');
                return emitRecords(rest);
              }

              emitter.emit('record', formatted);
              return emitRecords(rest);
            }

            console.log(record); // eslint-disable-line
            const [recordData] = record.metadata[0].record;

            if (filterComponentRecords && isComponentRecord(recordData)) {
              debug('Filtering component record');
              return emitRecords(rest);
            }

            if (filterIsbnless && !hasIsbn(recordData)) {
              debug('Filtering isbnless record');
              return emitRecords(rest);
            }

            const metadata = await formatMetadata(record.metadata[0]);
            emitter.emit('record', {...formatted, metadata});
            return emitRecords(rest);
          }

          function isDeleted(header) {
            return header.status === 'deleted';
          }

          function hasIsbn(recordData) {
            const subfields = getFields(recordData, '020');
            return subfields.some(({$}) => $.code === 'a');
          }

          function isComponentRecord(recordData) {
            const f773s = getFields(recordData, '773');
            const leader = Object.values(recordData.leader[0]);
            const leaderABD = (/[abd]/u).test(leader[7]);
            return leaderABD || f773s.length > 0;
          }


          function getFields(recordData, tag) {
            if (recordData.datafield === undefined) {
              return [];
            }

            return Object.values(recordData.datafield)
              .filter(obj => '$' in obj && 'subfield' in obj)
              .filter(obj => obj.$.tag === tag)
              .flatMap(({subfield}) => subfield);
          }

          function formatRecord() {
            const obj = {
              identifier: record.header[0].identifier[0],
              datestamp: moment(record.header[0].datestamp[0])
            };

            if (record.header[0].$?.status) {
              return {
                header: {
                  ...obj, status: record.header[0].$.status
                }
              };
            }

            return {header: obj};
          }
        }
      }
    }
  }

  async function doFetch(url) {
    if (apiKeyHeader && apiKey) {
      const headers = {};
      headers[apiKeyHeader] = apiKey;
      headers.Accept = '*/*';
      headers['User-Agent'] = 'Melinda-oai-pmh-client';
      const response = await fetch(url, {
        headers
      });

      debug(`Request response: ${JSON.stringify(response)}`);

      return response;
    }

    const response = await fetch(url);
    debug(`Request response: ${JSON.stringify(response)}`);
    return response;
  }

  function createFormatter() {
    if (metadataFormat === metadataFormats.object) {
      return metadata => metadata;
    }

    if (metadataFormat === metadataFormats.string) {
      const builder = new XMLBuilder({
        xmldec: {
          version: '1.0',
          encoding: 'UTF-8',
          standalone: false
        },
        renderOpts: {
          pretty: true,
          indent: '\t'
        }
      });

      return metadata => {
        const [[key, value]] = Object.entries(metadata);
        return builder.buildObject({[key]: value[0]});
      };
    }

    if (metadataFormat === metadataFormats.marcJson) {
      const builder = new XMLBuilder({
        xmldec: {
          version: '1.0',
          encoding: 'UTF-8',
          standalone: false
        },
        renderOpts: {
          pretty: true,
          indent: '\t'
        }
      });

      return async metadata => {
        const [[key, value]] = Object.entries(metadata);
        const xmlString = builder.buildObject({[key]: value[0]});
        const record = await MARCXML.from(xmlString, {subfieldValues: false});
        return record;
      };
    }

    throw new Error(`Invalid metadata format: ${metadataFormat}`);
  }
};
