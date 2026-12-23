const BRANCH_PATTERNS = [
  { id: 'computer_engineering', pattern: /\b(computer\s+engineering|c\.?e\.?|cse)\b/i },
  { id: 'information_technology', pattern: /\b(information\s+technology|i\.?t\.?)\b/i },
  { id: 'mechanical_engineering', pattern: /\b(mechanical\s+engineering|mech)\b/i },
  { id: 'civil_engineering', pattern: /\b(civil\s+engineering)\b/i },
  { id: 'electrical_engineering', pattern: /\b(electrical\s+engineering)\b/i },
  {
    id: 'electronics_communication',
    pattern: /\b(electronics\s*(?:&|and)?\s*communication|e\.?c\.?)\b/i,
  },
];

export function parseSessionAndYear(rawSession, title = '') {
  const combined = `${rawSession || ''} ${title}`.trim();
  const shortMatch = /\b([SW])(20\d{2})\b/i.exec(combined);
  if (shortMatch) {
    return {
      examSession: shortMatch[1].toUpperCase() === 'S' ? 'summer' : 'winter',
      academicYear: Number.parseInt(shortMatch[2], 10),
    };
  }

  let examSession = null;
  if (/\bsummer\b/i.test(combined)) examSession = 'summer';
  else if (/\bwinter\b/i.test(combined)) examSession = 'winter';

  const yearMatch = /\b(20\d{2})\b/.exec(combined);
  return {
    examSession,
    academicYear: yearMatch ? Number.parseInt(yearMatch[1], 10) : null,
  };
}

export function extractMetadataHints(title, defaults = {}) {
  const semMatch = /\bsem(?:ester)?\s*[-:#]?\s*([1-8])\b/i.exec(title || '');
  const semester =
    defaults.semester ?? (semMatch ? Number.parseInt(semMatch[1], 10) : null);

  let branchId = defaults.branchId ?? null;
  if (!branchId && title) {
    const matched = BRANCH_PATTERNS.find((b) => b.pattern.test(title));
    branchId = matched ? matched.id : null;
  }

  const { examSession, academicYear } = parseSessionAndYear(
    defaults.rawSession,
    title
  );

  const codeMatch = /\b(\d{6,7})\b/.exec(title || '');
  return {
    branchId,
    semester,
    subjectCode: defaults.subjectCode ?? (codeMatch ? codeMatch[1] : null),
    academicYear: defaults.academicYear ?? academicYear,
    examSession: defaults.examSession ?? examSession,
  };
}

function resolveCandidateUrl(rawUrl, baseUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    return new URL(rawUrl.trim(), baseUrl).toString();
  } catch {
    return null;
  }
}

export function parseCircularsApiResponse(payload, baseUrl) {
  if (!payload || !Array.isArray(payload.data)) return [];
  const results = [];
  const seen = new Set();

  for (const row of payload.data) {
    const primaryDoc = Array.isArray(row?.documents)
      ? row.documents.find((d) => d?.is_primary) || row.documents[0]
      : null;
    const url = resolveCandidateUrl(row?.file_url || primaryDoc?.file_url, baseUrl);
    const title = String(row?.title || primaryDoc?.file_name || '').trim();
    if (!url || !title || seen.has(url)) continue;
    seen.add(url);

    const yearFromDate =
      typeof row?.created_at === 'string' && /^20\d{2}/.test(row.created_at)
        ? Number.parseInt(row.created_at.slice(0, 4), 10)
        : null;

    const hints = extractMetadataHints(title, { academicYear: yearFromDate });
    results.push({ url, title, ...hints });
  }

  return results;
}

export function parseQuestionPapersApiResponse(payload, baseUrl) {
  if (!payload || !Array.isArray(payload.data)) return [];
  const results = [];
  const seen = new Set();

  for (const row of payload.data) {
    if (row?.is_deleted || row?.is_active === false) continue;
    const url = resolveCandidateUrl(row?.pdf_file_url || row?.pdf_url, baseUrl);
    if (!url || seen.has(url)) continue;
    seen.add(url);

    const code = String(row?.code || '').trim();
    const course = String(row?.course || 'GTU').trim();
    const session = String(row?.session || '').trim();
    const subjectName = String(row?.subject || '').trim();
    const title = [course, code, subjectName || 'Question Paper', session && `(${session})`]
      .filter(Boolean)
      .join(' ');

    const hints = extractMetadataHints(title, {
      subjectCode: code || null,
      semester:
        typeof row?.semester === 'number' && row.semester >= 1 && row.semester <= 8
          ? row.semester
          : null,
      rawSession: session,
    });

    results.push({ url, title, ...hints });
  }

  return results;
}

export function parseExamScheduleSessions(payload, baseUrl) {
  if (!payload || !Array.isArray(payload.data)) return [];
  return payload.data
    .filter((s) => s?.status === 'Published' && s?.session_code)
    .map((s) => ({
      sessionCode: String(s.session_code),
      sessionName: String(s.session_name || s.session_code),
      practicalUrl: new URL(
        `${encodeURIComponent(s.session_code)}/practical/`,
        baseUrl
      ).toString(),
    }));
}

export function parseExamSchedulePracticalResponse(
  payload,
  { sessionCode = '', archiveFileBaseUrl = 'https://www.gtu.ac.in/api/v1/public/exam-schedule/archive/file/' } = {}
) {
  if (!payload || !Array.isArray(payload.data)) return [];
  const results = [];
  const seen = new Set();
  let currentProgram = '';

  for (const block of payload.data) {
    if (block?.type === 'heading' && block?.text) {
      currentProgram = String(block.text).trim();
      continue;
    }
    if (block?.type !== 'table' || !Array.isArray(block?.rows)) continue;

    for (const row of block.rows) {
      if (!Array.isArray(row?.cells)) continue;
      for (const cell of row.cells) {
        if (!cell?.key) continue;
        const encodedKey = String(cell.key)
          .split('/')
          .map((seg) => encodeURIComponent(seg))
          .join('/');
        const url = `${archiveFileBaseUrl}${encodedKey}`;
        if (seen.has(url)) continue;
        seen.add(url);

        const label = String(row.label || cell.text || '').trim();
        const fileName = String(cell.key).split('/').pop() || 'Timetable.pdf';
        const title = [currentProgram, label, sessionCode, 'Practical Timetable', `(${fileName})`]
          .filter(Boolean)
          .join(' ');
        const hints = extractMetadataHints(title, { rawSession: sessionCode });
        results.push({ url, title, ...hints });
      }
    }
  }

  return results;
}
