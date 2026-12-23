import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_MAX_PDF_BYTES = 25 * 1024 * 1024; // 25 MB

export function validatePdfBuffer(
  buffer,
  { maxBytes = DEFAULT_MAX_PDF_BYTES, contentType = 'application/pdf' } = {}
) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { valid: false, reason: 'Empty PDF payload' };
  }

  if (buffer.length > maxBytes) {
    return {
      valid: false,
      reason: `PDF exceeds max size limit (${buffer.length} > ${maxBytes})`,
    };
  }

  const normalizedMime = String(contentType).split(';')[0].trim().toLowerCase();
  if (
    normalizedMime &&
    normalizedMime !== 'application/pdf' &&
    normalizedMime !== 'application/octet-stream'
  ) {
    return { valid: false, reason: `Invalid MIME type: ${normalizedMime}` };
  }

  const header = buffer.subarray(0, 5).toString('ascii');
  if (header !== '%PDF-') {
    return { valid: false, reason: 'Missing %PDF- magic file signature' };
  }

  const textSample = buffer.toString('latin1');
  if (!textSample.includes('%%EOF')) {
    return { valid: false, reason: 'Truncated PDF missing %%EOF trailer' };
  }

  // Estimate page count from PDF page dictionary markers or /Count tree
  const pageMatches = textSample.match(/\/Type\s*\/Page\b(?!s)/g);
  let pageCount = pageMatches ? pageMatches.length : 0;
  if (pageCount === 0) {
    const countMatch = textSample.match(/\/Count\s+(\d+)/);
    if (countMatch?.[1]) {
      pageCount = Number.parseInt(countMatch[1], 10);
    }
  }

  if (!Number.isFinite(pageCount) || pageCount < 1) {
    return { valid: false, reason: 'Unable to verify at least 1 PDF page' };
  }

  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

  return {
    valid: true,
    sha256,
    fileSize: buffer.length,
    mimeType: 'application/pdf',
    pageCount,
  };
}

export async function runClamAvScan(filePath) {
  try {
    await execFileAsync('clamscan', ['--no-summary', filePath]);
    return { scanned: true, clean: true };
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return {
        scanned: false,
        clean: true,
        warning: 'clamscan binary not installed in this environment',
      };
    }
    if (error && error.code === 1) {
      return {
        scanned: true,
        clean: false,
        reason: `Malware detected by ClamAV: ${error.stdout || error.message}`,
      };
    }
    throw error;
  }
}
