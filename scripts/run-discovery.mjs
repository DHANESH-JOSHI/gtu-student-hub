import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { fetchWithSafeRedirects } from '../ingestion/validators/ssrfGuard.mjs';
import { validatePdfBuffer } from '../ingestion/validators/pdfValidator.mjs';
import { extractLinksFromHtml } from '../ingestion/parsers/gtuHtmlParser.mjs';
import {
  parseCircularsApiResponse,
  parseExamSchedulePracticalResponse,
  parseExamScheduleSessions,
  parseQuestionPapersApiResponse,
} from '../ingestion/parsers/gtuApiParser.mjs';
import { classifyArrearsNotice } from '../ingestion/parsers/arrearsClassifier.mjs';

dns.setDefaultResultOrder('ipv4first');

const ROOT = path.resolve(import.meta.dirname, '..');
const SOURCES_PATH = path.join(ROOT, 'ingestion/sources/gtu-sources.json');
const MAX_PDFS_PER_SOURCE = Number.parseInt(process.env.MAX_PDFS_PER_SOURCE || '5', 10);

async function postSyncWithRetry(apiBaseUrl, hmacSecret, payload, maxAttempts = 3) {
  const body = JSON.stringify(payload);
  const signature = crypto
    .createHmac('sha256', hmacSecret)
    .update(body)
    .digest('hex');

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const res = await fetch(`${apiBaseUrl}/internal/ingestion/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hub-Signature-256': `sha256=${signature}`,
      },
      body,
    });

    if (res.ok) {
      return res.json();
    }
    if (attempt === maxAttempts || res.status < 500) {
      throw new Error(`Sync failed (${res.status}): ${await res.text()}`);
    }
    await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1)));
  }
  return null;
}

async function collectCandidatesForSource(source) {
  const allowedDomains = [source.domain, 'gtu.ac.in'];
  const { response, finalUrl } = await fetchWithSafeRedirects(source.url, {
    allowedDomains,
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${finalUrl}`);
  }

  if (source.parser === 'gtu-circulars-api') {
    const json = await response.json();
    return parseCircularsApiResponse(json, finalUrl);
  }

  if (source.parser === 'gtu-papers-api') {
    const json = await response.json();
    return parseQuestionPapersApiResponse(json, finalUrl);
  }

  if (source.parser === 'gtu-exam-schedule-api') {
    const sessionsJson = await response.json();
    const sessions = parseExamScheduleSessions(sessionsJson, finalUrl);
    const activeSession = sessions[0];
    if (!activeSession) return [];

    const practicalRes = await fetchWithSafeRedirects(activeSession.practicalUrl, {
      allowedDomains,
    });
    if (!practicalRes.response.ok) {
      throw new Error(
        `HTTP ${practicalRes.response.status} from ${practicalRes.finalUrl}`
      );
    }
    const practicalJson = await practicalRes.response.json();
    return parseExamSchedulePracticalResponse(practicalJson, {
      sessionCode: activeSession.sessionCode,
    });
  }

  const html = await response.text();
  return extractLinksFromHtml(html, finalUrl).filter((l) =>
    /\.pdf($|\?)/i.test(l.url)
  );
}

async function main() {
  const sources = JSON.parse(fs.readFileSync(SOURCES_PATH, 'utf8'));
  const targetSourceId = process.env.SOURCE_ID || null;
  const apiBaseUrl = process.env.API_BASE_URL || '';
  const hmacSecret = process.env.INGESTION_HMAC_SECRET || '';
  const dryRun = !apiBaseUrl || !hmacSecret;

  const activeSources = sources.filter(
    (s) => s.isActive && (!targetSourceId || s.sourceId === targetSourceId)
  );

  const discoveredItems = [];
  const jobSummaries = [];

  for (const source of activeSources) {
    const jobId = `job-${source.sourceId}-${Date.now()}`;
    try {
      const candidates = await collectCandidatesForSource(source);
      const selected = candidates.slice(0, MAX_PDFS_PER_SOURCE);
      const settled = await Promise.all(
        selected.map(async (link) => {
          let pdfRes;
          try {
            pdfRes = await fetchWithSafeRedirects(link.url, {
              allowedDomains: [source.domain, 'gtu.ac.in'],
            });
          } catch {
            return null;
          }
          if (!pdfRes.response.ok) return null;

          const buf = Buffer.from(await pdfRes.response.arrayBuffer());
          const validation = validatePdfBuffer(buf, {
            contentType: pdfRes.response.headers.get('content-type') || '',
          });

          const arrearsEval = classifyArrearsNotice({
            title: link.title,
            sourceCategory: source.supportedCategories[0] || 'circular',
          });

          const defaultCat = source.supportedCategories[0] || 'circular';
          const category = arrearsEval.isArrears
            ? 'arrears'
            : defaultCat === 'question_paper' || defaultCat === 'academic_calendar'
              ? defaultCat
              : /\btime\s*table\b/i.test(link.title)
                ? 'timetable'
                : /\bsyllabus\b/i.test(link.title)
                  ? 'syllabus'
                  : defaultCat;

          return {
            sourceId: source.sourceId,
            category,
            title: link.title,
            sourceUrl: pdfRes.finalUrl,
            branchId: link.branchId ?? null,
            semester: link.semester ?? null,
            subjectCode: link.subjectCode ?? null,
            academicYear: link.academicYear ?? null,
            examSession: link.examSession ?? null,
            permissionStatus: source.permissionStatus,
            autoPublishEnabled: source.autoPublishEnabled,
            validation,
            arrearsEval,
            discoveredAt: new Date().toISOString(),
          };
        })
      );

      const validItems = settled.filter(Boolean);
      discoveredItems.push(...validItems);

      jobSummaries.push({
        jobId,
        sourceId: source.sourceId,
        status: 'succeeded',
        discoveredCount: validItems.length,
      });
    } catch (error) {
      jobSummaries.push({
        jobId,
        sourceId: source.sourceId,
        status: 'failed',
        failureReason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  let syncResult = null;
  if (!dryRun) {
    syncResult = await postSyncWithRetry(apiBaseUrl, hmacSecret, {
      jobs: jobSummaries,
      items: discoveredItems,
    });
  }

  console.log(
    JSON.stringify({
      dryRun,
      sourcesChecked: activeSources.length,
      itemsDiscovered: discoveredItems.length,
      jobSummaries,
      syncResult,
    })
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
