import type { TypeCastField } from '../../../index.js';
import { Buffer } from 'node:buffer';
import { describe, it, strict } from 'poku';
import Packet from '../../../lib/packets/packet.js';
import getBinaryParser from '../../../lib/parsers/binary_parser.js';
import getStaticBinaryParser from '../../../lib/parsers/static_binary_parser.js';
import getStaticTextParser from '../../../lib/parsers/static_text_parser.js';
import getTextParser from '../../../lib/parsers/text_parser.js';

type PacketInstance = InstanceType<typeof Packet>;
type Row = Record<string, Buffer | null>;
type Options = Record<string, unknown>;
type Fixture = {
  chunk: Buffer;
  packet: PacketInstance;
  offsets: number[];
};

const BINARY_CHARSET = 63;
const VAR_STRING = 0xfd;
const CHUNK_SIZE = 64 * 1024;
const SMALL_VALUE = Buffer.from('0123456789abcdef', 'hex');
const LARGE_VALUE = Buffer.alloc(4096, 0x22);

const fields = Array.from({ length: 16 }, (_, i) => ({
  name: `f${i}`,
  columnType: VAR_STRING,
  characterSet: BINARY_CHARSET,
  encoding: 'binary',
  flags: 0,
  decimals: 0,
  columnLength: 0,
  schema: 'test',
  table: 't',
  orgName: `f${i}`,
  orgTable: 't',
}));

const values = Array.from({ length: fields.length }, (_, i) =>
  Buffer.from([0x40 + i])
);
values[0] = LARGE_VALUE;
values[15] = SMALL_VALUE;

const writeValue = (target: Buffer, offset: number, value: Buffer) => {
  if (value.length < 0xfb) {
    target[offset++] = value.length;
  } else if (value.length <= 0xffff) {
    target[offset++] = 0xfc;
    target[offset++] = value.length & 0xff;
    target[offset++] = value.length >>> 8;
  } else {
    throw new Error('Value is too large for this fixture');
  }
  const payload = offset;
  value.copy(target, offset);
  return { payload, end: offset + value.length };
};

const writeValues = (chunk: Buffer, offset: number) => {
  const offsets: number[] = [];
  for (const value of values) {
    const written = writeValue(chunk, offset, value);
    offsets.push(written.payload);
    offset = written.end;
  }
  return { offsets, end: offset };
};

const buildTextRow = (): Fixture => {
  const chunk = Buffer.alloc(CHUNK_SIZE, 0xaa);
  const { offsets, end } = writeValues(chunk, 4);
  return { chunk, packet: new Packet(0, chunk, 0, end), offsets };
};

const buildBinaryRow = (): Fixture => {
  const chunk = Buffer.alloc(CHUNK_SIZE, 0xaa);
  chunk.fill(0, 4, 8);
  const { offsets, end } = writeValues(chunk, 8);
  return { chunk, packet: new Packet(0, chunk, 0, end), offsets };
};

const parseCompiledText = (
  packet: PacketInstance,
  options: Options = {}
): Row => {
  const Parser = getTextParser(fields, options, {});
  return new Parser(fields).next(packet, fields, options) as Row;
};

const parseStaticText = (
  packet: PacketInstance,
  options: Options = {}
): Row => {
  const parser = getStaticTextParser(fields, options, {});
  return parser.next(packet, fields, options) as Row;
};

const parseCompiledBinary = (
  packet: PacketInstance,
  options: Options = {}
): Row => {
  const Parser = getBinaryParser(fields, options, {});
  return new Parser(fields).next(packet, fields, options) as Row;
};

const parseStaticBinary = (
  packet: PacketInstance,
  options: Options = {}
): Row => {
  const Parser = getStaticBinaryParser(fields, options, {});
  return new Parser().next(packet, fields, options) as Row;
};

const parserCases = [
  { name: 'compiled text', build: buildTextRow, parse: parseCompiledText },
  { name: 'static text', build: buildTextRow, parse: parseStaticText },
  {
    name: 'compiled binary',
    build: buildBinaryRow,
    parse: parseCompiledBinary,
  },
  { name: 'static binary', build: buildBinaryRow, parse: parseStaticBinary },
];

const expectBuffer = (value: Buffer | null): Buffer => {
  strict.ok(value);
  return value as Buffer;
};

describe('Row buffer retention', () => {
  for (const { name, build, parse } of parserCases) {
    it(`${name}: detached small binary value`, () => {
      const { chunk, packet, offsets } = build();
      const row = parse(packet);
      const value = expectBuffer(row.f15);

      strict.equal(value.length, SMALL_VALUE.length);
      strict.notEqual(value.buffer, chunk.buffer);
      strict.equal(value.buffer.byteLength, value.length);

      chunk[offsets[15]] = 0xff;
      strict.equal(value.toString('hex'), SMALL_VALUE.toString('hex'));
    });

    it(`${name}: large binary value stays zero-copy`, () => {
      const { chunk, packet, offsets } = build();
      const row = parse(packet);
      const value = expectBuffer(row.f0);

      strict.equal(value.length, LARGE_VALUE.length);
      strict.equal(value.buffer, chunk.buffer);
      strict.equal(value.byteOffset, offsets[0]);

      chunk[offsets[0]] = 0xff;
      strict.equal(value[0], 0xff);
    });
  }

  it('typeCast false: small values are detached and large values are not', () => {
    const { chunk, packet, offsets } = buildTextRow();
    const row = parseCompiledText(packet, { typeCast: false });
    const small = expectBuffer(row.f15);
    const large = expectBuffer(row.f0);

    strict.notEqual(small.buffer, chunk.buffer);
    strict.equal(large.buffer, chunk.buffer);

    chunk[offsets[15]] = 0xff;
    chunk[offsets[0]] = 0xff;
    strict.equal(small.toString('hex'), SMALL_VALUE.toString('hex'));
    strict.equal(large[0], 0xff);
  });

  it('typeCast buffer accessor: small values are detached', () => {
    const { chunk, packet } = buildBinaryRow();
    const options = {
      typeCast: (field: TypeCastField) => field.buffer(),
    };
    const row = parseCompiledBinary(packet, options);
    const value = expectBuffer(row.f15);

    strict.notEqual(value.buffer, chunk.buffer);
  });

  it('readBuffer: small values are detached and large values are not', () => {
    const chunk = Buffer.alloc(CHUNK_SIZE, 0xaa);
    const packet = new Packet(0, chunk, 0, chunk.length);

    packet.offset = 16;
    const small = packet.readBuffer(SMALL_VALUE.length);
    strict.notEqual(small.buffer, chunk.buffer);
    strict.equal(small.buffer.byteLength, small.length);

    packet.offset = 1024;
    const large = packet.readBuffer(LARGE_VALUE.length);
    strict.equal(large.buffer, chunk.buffer);
    strict.equal(large.byteOffset, 1024);
  });
});
