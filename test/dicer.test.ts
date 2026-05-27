import { describe, it, expect } from 'vitest';
import Dicer, { Dicer as NamedDicer, HeaderParser, PartStream } from '../src/index.js';
import type { MultipartHeaders } from '../src/index.js';

interface ParsedPart {
  headers: MultipartHeaders;
  body: string;
}

/**
 * Build a CRLF-delimited multipart body. Dicer synthesizes the leading CRLF
 * before the first boundary, so the body starts directly with `--boundary`.
 */
function buildMultipart(
  boundary: string,
  parts: Array<{ headers: Record<string, string>; body: string }>
): Buffer {
  let out = '';
  for (const part of parts) {
    out += `--${boundary}\r\n`;
    for (const [name, value] of Object.entries(part.headers)) {
      out += `${name}: ${value}\r\n`;
    }
    out += `\r\n${part.body}\r\n`;
  }
  out += `--${boundary}--\r\n`;
  return Buffer.from(out, 'latin1');
}

function parse(boundary: string, body: Buffer, chunkSize?: number): Promise<ParsedPart[]> {
  return new Promise((resolve, reject) => {
    const dicer = new Dicer({ boundary });
    const parts: ParsedPart[] = [];

    dicer.on('part', (part: PartStream) => {
      const collected: ParsedPart = { headers: {}, body: '' };
      const chunks: Buffer[] = [];
      part.on('header', (headers: MultipartHeaders) => {
        collected.headers = headers;
      });
      part.on('data', (chunk: Buffer) => chunks.push(chunk));
      part.on('end', () => {
        collected.body = Buffer.concat(chunks).toString('latin1');
        parts.push(collected);
      });
      part.on('error', reject);
    });

    dicer.on('error', reject);
    dicer.on('finish', () => resolve(parts));

    if (chunkSize) {
      for (let i = 0; i < body.length; i += chunkSize) {
        dicer.write(body.subarray(i, i + chunkSize));
      }
      dicer.end();
    } else {
      dicer.end(body);
    }
  });
}

describe('@dcmjs/dicer exports', () => {
  it('exposes the same class as default and named export', () => {
    expect(Dicer).toBe(NamedDicer);
    expect(typeof HeaderParser).toBe('function');
    expect(typeof PartStream).toBe('function');
  });

  it('throws without a boundary', () => {
    // @ts-expect-error intentionally missing config
    expect(() => new Dicer()).toThrow(/Boundary required/);
    expect(() => new Dicer({})).toThrow(/Boundary required/);
  });
});

describe('multipart parsing', () => {
  const boundary = 'gc0p4Jq0M2Yt08jU534c0p';

  it('parses a single part with headers and body', async () => {
    const body = buildMultipart(boundary, [
      { headers: { 'Content-Type': 'application/dicom' }, body: 'DICM-PAYLOAD' },
    ]);
    const parts = await parse(boundary, body);

    expect(parts).toHaveLength(1);
    expect(parts[0].headers['content-type']).toEqual(['application/dicom']);
    expect(parts[0].body).toBe('DICM-PAYLOAD');
  });

  it('parses multiple parts (multipart/related, DICOMweb STOW-RS style)', async () => {
    const body = buildMultipart(boundary, [
      { headers: { 'Content-Type': 'application/dicom' }, body: 'first-instance' },
      { headers: { 'Content-Type': 'application/dicom' }, body: 'second-instance' },
      { headers: { 'Content-Type': 'application/dicom' }, body: 'third-instance' },
    ]);
    const parts = await parse(boundary, body);

    expect(parts.map((p) => p.body)).toEqual([
      'first-instance',
      'second-instance',
      'third-instance',
    ]);
    for (const part of parts) {
      expect(part.headers['content-type']).toEqual(['application/dicom']);
    }
  });

  it('produces identical results when the body is fed in small chunks', async () => {
    const body = buildMultipart(boundary, [
      { headers: { 'Content-Type': 'application/dicom' }, body: 'A'.repeat(5000) },
      { headers: { 'Content-Type': 'text/plain' }, body: 'B'.repeat(3000) },
    ]);

    const whole = await parse(boundary, body);
    const chunked = await parse(boundary, body, 7);

    expect(chunked).toEqual(whole);
    expect(chunked[0].body).toBe('A'.repeat(5000));
    expect(chunked[1].body).toBe('B'.repeat(3000));
  });

  it('preserves binary payloads exactly', async () => {
    const binary = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x0d, 0x0a, 0x2d, 0x2d, 0x42]);
    const out = `--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`;
    const head = Buffer.from(out, 'latin1');
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'latin1');
    const body = Buffer.concat([head, binary, tail]);

    const received: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      const dicer = new Dicer({ boundary });
      dicer.on('part', (part: PartStream) => {
        part.on('data', (c: Buffer) => received.push(c));
        part.on('error', reject);
      });
      dicer.on('error', reject);
      dicer.on('finish', () => resolve());
      dicer.end(body);
    });

    expect(Buffer.concat(received)).toEqual(binary);
  });
});

describe('HeaderParser', () => {
  it('parses header pairs with lowercase names', async () => {
    const headers = await new Promise<MultipartHeaders>((resolve, reject) => {
      const parser = new HeaderParser();
      parser.on('header', resolve);
      parser.on('error', reject);
      parser.push(Buffer.from('Content-Type: application/dicom\r\nContent-ID: <1>\r\n\r\n'));
    });

    expect(headers['content-type']).toEqual(['application/dicom']);
    expect(headers['content-id']).toEqual(['<1>']);
  });
});
