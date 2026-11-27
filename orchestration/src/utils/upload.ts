import Busboy from 'busboy';
import type { RequestHandler } from 'express';

export interface MemoryUpload {
  fieldname: string;
  originalname: string;
  encoding: string;
  mimetype: string;
  buffer: Buffer;
  size: number;
}

declare global {
  namespace Express {
    interface Request { file?: MemoryUpload }
  }
}

/** Buffer one authenticated upload; filenames use UTF-8 or their explicit RFC 5987 charset. */
export function singleFileUpload(maxBytes: number): RequestHandler {
  return (req, res, next) => {
    if (!req.is('multipart/form-data')) return next();
    let parser: ReturnType<typeof Busboy> | undefined;
    let finished = false;
    let uploaded: Omit<MemoryUpload, 'buffer' | 'size'> | undefined;
    const chunks: Buffer[] = [];
    req.body = Object.create(null);

    function aborted() { fail('UPLOAD_ABORTED', 'Upload request was aborted'); }
    function fail(code: string, message: string, status = 400) {
      if (finished) return;
      finished = true;
      req.removeListener('aborted', aborted);
      if (parser) {
        req.unpipe(parser);
        // Busboy updates the active file stream after emitting limit events.
        // Destroying it inside that callback would invalidate its own state.
        queueMicrotask(() => parser?.destroy());
      }
      req.resume();
      if (!res.destroyed && !res.writableEnded) res.status(status).json({ error: message, code });
    }
    try {
      parser = Busboy({
        headers: req.headers,
        defCharset: 'utf8',
        defParamCharset: 'utf8',
        limits: { fileSize: maxBytes, files: 1, fields: 16, parts: 17, fieldSize: 8192, fieldNameSize: 100 },
      });
    } catch { fail('INVALID_MULTIPART', 'Invalid multipart upload'); return; }

    parser.on('field', (name, value, info) => {
      if (info.nameTruncated) return fail('LIMIT_FIELD_KEY', 'Upload field name is too long');
      if (info.valueTruncated) return fail('LIMIT_FIELD_VALUE', 'Upload field value is too long');
      if (!finished) req.body[name] = value;
    });
    parser.on('file', (name, stream, info) => {
      stream.on('error', () => fail('INVALID_MULTIPART', 'Upload file stream failed'));
      if (name !== 'file' || uploaded) {
        stream.resume();
        fail('LIMIT_UNEXPECTED_FILE', 'Only one file field is accepted');
        return;
      }
      if (!info.filename) { stream.resume(); return; }
      uploaded = { fieldname: name, originalname: info.filename, encoding: info.encoding, mimetype: info.mimeType };
      stream.on('limit', () => fail('LIMIT_FILE_SIZE', 'File exceeds the upload limit', 413));
      stream.on('data', (chunk: Buffer) => { if (!finished) chunks.push(chunk); });
    });
    parser.on('filesLimit', () => fail('LIMIT_FILE_COUNT', 'Only one file is accepted'));
    parser.on('fieldsLimit', () => fail('LIMIT_FIELD_COUNT', 'Too many upload fields'));
    parser.on('partsLimit', () => fail('LIMIT_PART_COUNT', 'Too many upload parts'));
    parser.on('error', () => fail('INVALID_MULTIPART', 'Invalid multipart upload'));
    parser.on('close', () => {
      if (finished) return;
      finished = true;
      req.removeListener('aborted', aborted);
      if (uploaded) {
        const buffer = Buffer.concat(chunks);
        req.file = { ...uploaded, buffer, size: buffer.length };
      }
      next();
    });
    req.once('aborted', aborted);
    req.pipe(parser);
  };
}
