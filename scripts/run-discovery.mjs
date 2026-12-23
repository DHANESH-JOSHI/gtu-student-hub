import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fetchWithSafeRedirects } from '../ingestion/validators/ssrfGuard.mjs';
import { validatePdfBuffer } from '../ingestion/validators/pdfValidator.mjs';
import { extractLinksFromHtml } from '../ingestion/parsers/gtuHtmlParser.mjs';
import { classifyArrearsNotice } from '../ingestion/parsers/arrearsClassifier.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const SOURCES_PATH = path.join(ROOT, 'ingestion/sources/gtu-sources.json');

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
      const { response, finalUrl } = await fetchWithSafeRedirects(source.url, {
        allowedDomains: [source.domain, 'gtu.ac.in'],
      });

      if (!response.ok) {
        jobSummaries.push({
          jobId,
          sourceId: source.sourceId,
          status: 'failed',
          failureReason: `HTTP ${response.status} from ${finalUrl}`,
        });
        continue;
      }

      const html = await response.text();
      const links = extractLinksFromHtml(html, finalUrl).filter((l) =>
        /\.pdf($|\?)/i.test(l.url)
      );

      for (const link of links.slice(0, 25)) {
        const pdfRes = await fetchWithSafeRedirects(link.url, {
          allowedDomains: [source.domain, 'gtu.ac.in'],
        });
        if (!pdfRes.response.ok) continue;

        const buf = Buffer.from(await pdfRes.response.arrayBuffer());
        const validation = validatePdfBuffer(buf, {
          contentType: pdfRes.response.headers.get('content-type') || '',
        });

        const arrearsEval = classifyArrearsNotice({
          title: link.title,
          sourceCategory: source.supportedCategories[0] || 'circular',
        });

        const category = arrearsEval.isArrears
          ? 'arrears'
          : /\btime\s*table\b/i.test(link.title)
            ? 'timetable'
            : source.supportedCategories[0] || 'circular';

        discoveredItems.push({
          sourceId: source.sourceId,
          category,
          title: link.title,
          sourceUrl: pdfRes.finalUrl,
          permissionStatus: source.permissionStatus,
          autoPublishEnabled: source.autoPublishEnabled,
          validation,
          arrearsEval,
          discoveredAt: new Date().toISOString(),
        });
      }

      jobSummaries.push({
        jobId,
        sourceId: source.sourceId,
        status: 'succeeded',
        discoveredCount: links.length,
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

  console.log(
    JSON.stringify({
      dryRun,
      sourcesChecked: activeSources.length,
      itemsDiscovered: discoveredItems.length,
      jobSummaries,
    })
  );

  if (!dryRun) {
    await postSyncWithRetry(apiBaseUrl, hmacSecret, {
      jobs: jobSummaries,
      items: discoveredItems,
    });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
