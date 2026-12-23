import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertSafeGtuUrl,
  fetchWithSafeRedirects,
} from '../ingestion/validators/ssrfGuard.mjs';
import { validatePdfBuffer } from '../ingestion/validators/pdfValidator.mjs';
import { classifyArrearsNotice } from '../ingestion/parsers/arrearsClassifier.mjs';
import { extractLinksFromHtml } from '../ingestion/parsers/gtuHtmlParser.mjs';
import {
  parseCircularsApiResponse,
  parseExamSchedulePracticalResponse,
  parseQuestionPapersApiResponse,
} from '../ingestion/parsers/gtuApiParser.mjs';

test('SSRF guard allows official GTU HTTPS URLs and blocks private/untrusted hosts', () => {
  assert.equal(
    assertSafeGtuUrl('https://www.gtu.ac.in/api/v1/site/category-circulars/').hostname,
    'www.gtu.ac.in'
  );
  assert.equal(
    assertSafeGtuUrl('https://s3-ap-southeast-1.amazonaws.com/gtusitecirculars/uploads/2026/test.pdf').hostname,
    's3-ap-southeast-1.amazonaws.com'
  );
  assert.equal(
    assertSafeGtuUrl('https://timetable.gtu.ac.in/').hostname,
    'timetable.gtu.ac.in'
  );

  assert.throws(() => assertSafeGtuUrl('http://www.gtu.ac.in/Circular.aspx'));
  assert.throws(() => assertSafeGtuUrl('https://s3-ap-southeast-1.amazonaws.com/other-bucket/test.pdf'));
  assert.throws(() => assertSafeGtuUrl('https://169.254.169.254/latest/meta-data'));
  assert.throws(() => assertSafeGtuUrl('https://127.0.0.1/admin'));
  assert.throws(() => assertSafeGtuUrl('https://evil.example.com/gtu.ac.in.pdf'));
});

test('SSRF redirect validator blocks open redirects to external domains', async () => {
  const mockFetch = async () =>
    new Response(null, {
      status: 302,
      headers: { location: 'https://evil.example.com/malware.pdf' },
    });

  await assert.rejects(
    () =>
      fetchWithSafeRedirects('https://www.gtu.ac.in/redirect', {
        fetchImpl: mockFetch,
      }),
    /untrusted domain/
  );
});

test('PDF validator checks magic bytes, trailer, page count, and SHA-256', () => {
  const fakeExe = Buffer.from('MZ\x90\x00not a pdf');
  assert.equal(validatePdfBuffer(fakeExe).valid, false);

  const validSample = Buffer.from(
    '%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n%%EOF'
  );
  const res = validatePdfBuffer(validSample);
  assert.equal(res.valid, true);
  assert.equal(res.pageCount, 1);
  assert.match(res.sha256, /^[a-f0-9]{64}$/);
});

test('Independent arrears classifier separates regular timetables and quarantines uncertain notices', () => {
  const regular = classifyArrearsNotice({
    title: 'BE Semester 6 Regular Exam Timetable Summer 2026',
  });
  assert.equal(regular.isArrears, false);

  const uncertainArrears = classifyArrearsNotice({
    title: 'Remedial notice',
  });
  assert.equal(uncertainArrears.isArrears, true);
  assert.equal(uncertainArrears.shouldQuarantine, true);

  const highConfArrears = classifyArrearsNotice({
    title: 'BE Sem 5 Remedial & Arrears Exam Timetable Computer Engineering',
    bodyText: 'Last date of registration 15-04-2026 for Computer Engineering Sem 5',
  });
  assert.equal(highConfArrears.isArrears, true);
  assert.equal(highConfArrears.noticeType, 'backlog_timetable');
  assert.deepEqual(highConfArrears.applicableSemesters, [5]);
  assert.equal(highConfArrears.shouldQuarantine, false);
});

test('HTML link extractor resolves relative GTU PDF links', () => {
  const html = `
    <a href="/uploads/circulars/2026/sem6.pdf">  GTU Sem 6 Circular  </a>
    <a href="javascript:void(0)">Ignore</a>
  `;
  const links = extractLinksFromHtml(html, 'https://www.gtu.ac.in/Circular.aspx');
  assert.deepEqual(links, [
    {
      url: 'https://www.gtu.ac.in/uploads/circulars/2026/sem6.pdf',
      title: 'GTU Sem 6 Circular',
    },
  ]);
});

test('GTU JSON API parsers extract circulars, question papers, and timetables', () => {
  const circulars = parseCircularsApiResponse(
    {
      success: true,
      data: [
        {
          title: 'Academic Calendar Sem 6 Summer 2026',
          created_at: '2026-12-19T12:00:00+05:30',
          file_url: 'https://s3-ap-southeast-1.amazonaws.com/gtusitecirculars/uploads/2026/cal.pdf',
        },
      ],
    },
    'https://www.gtu.ac.in/api/v1/site/category-circulars/'
  );
  assert.equal(circulars.length, 1);
  assert.equal(circulars[0].semester, 6);
  assert.equal(circulars[0].examSession, 'summer');
  assert.equal(circulars[0].academicYear, 2026);

  const papers = parseQuestionPapersApiResponse(
    {
      success: true,
      data: [
        {
          code: '3160704',
          course: 'BE',
          session: 'W2026',
          pdf_file_url:
            'https://s3-ap-southeast-1.amazonaws.com/gtusitecirculars/uploads/question-papers/W2026/BE/3160704.pdf',
        },
      ],
    },
    'https://www.gtu.ac.in/api/v1/question-papers/'
  );
  assert.equal(papers.length, 1);
  assert.equal(papers[0].subjectCode, '3160704');
  assert.equal(papers[0].examSession, 'winter');

  const practicals = parseExamSchedulePracticalResponse(
    {
      success: true,
      data: [
        { type: 'heading', text: 'Bachelor of Engineering' },
        {
          type: 'table',
          rows: [
            {
              label: 'Sem - 5',
              cells: [{ text: 'Sem - 5', key: 'Practical Timetable/W2026/BE/z1.pdf' }],
            },
          ],
        },
      ],
    },
    { sessionCode: 'W2026' }
  );
  assert.equal(practicals.length, 1);
  assert.equal(practicals[0].semester, 5);
  assert.match(practicals[0].url, /Practical%20Timetable\/W2026\/BE\/z1\.pdf$/);
});
