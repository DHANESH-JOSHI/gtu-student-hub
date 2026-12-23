const ARREARS_PATTERN = /\b(arrears?|backlog|remedial|detained|re-?exam)\b/i;
const REGULAR_PATTERN = /\b(regular\s+exam|regular\s+timetable)\b/i;

const BRANCH_KEYWORDS = {
  computer_engineering: /\b(computer\s+engineering|c\.?e\.?|cse)\b/i,
  information_technology: /\b(information\s+technology|i\.?t\.?)\b/i,
  mechanical_engineering: /\b(mechanical\s+engineering|mech)\b/i,
  civil_engineering: /\b(civil\s+engineering)\b/i,
  electrical_engineering: /\b(electrical\s+engineering)\b/i,
  electronics_communication: /\b(electronics\s*(?:&|and)?\s*communication|e\.?c\.?)\b/i,
};

/**
 * Independent Arrears Classifier (Part 12).
 * Never infers arrears notices from regular examination timetables.
 * Uncertain or ambiguous notices are flagged for quarantine.
 */
export function classifyArrearsNotice({ title = '', bodyText = '', sourceCategory = '' }) {
  const combined = `${title}\n${bodyText}`.trim();
  const hasArrearsSignal = ARREARS_PATTERN.test(combined);
  const hasRegularConflict = REGULAR_PATTERN.test(combined) && !hasArrearsSignal;

  if (!hasArrearsSignal || hasRegularConflict) {
    return {
      isArrears: false,
      confidence: 0,
      shouldQuarantine: sourceCategory === 'arrears',
      quarantineReason:
        sourceCategory === 'arrears'
          ? 'Expected arrears notice but lacked explicit arrears/backlog/remedial indicators'
          : null,
    };
  }

  let noticeType = 'circular';
  if (/\b(time\s*table|schedule)\b/i.test(combined)) {
    noticeType = 'backlog_timetable';
  } else if (/\b(registration|exam\s*form|fee\s*payment)\b/i.test(combined)) {
    noticeType = 'registration';
  } else if (/\b(eligibility|eligible|criteria)\b/i.test(combined)) {
    noticeType = 'eligibility';
  }

  const semMatches = new Set();
  const semRegex = /\bsem(?:ester)?\s*[-:#]?\s*([1-8])\b/gi;
  let m;
  while ((m = semRegex.exec(combined)) !== null) {
    semMatches.add(Number.parseInt(m[1], 10));
  }

  const applicableBranches = [];
  for (const [branchId, pattern] of Object.entries(BRANCH_KEYWORDS)) {
    if (pattern.test(combined)) {
      applicableBranches.push(branchId);
    }
  }

  const deadlines = [];
  const dateRegex = /\b(\d{1,2}[-/]\d{1,2}[-/]20\d{2})\b/g;
  while ((m = dateRegex.exec(combined)) !== null) {
    deadlines.push({ label: 'Mentioned Date', date: m[1] });
  }

  const subjectCodes = Array.from(
    new Set(combined.match(/\b\d{6,7}\b/g) ?? [])
  );

  // Conservative confidence scoring: uncertain arrears MUST quarantine
  let confidence = 0.5;
  if (ARREARS_PATTERN.test(title)) confidence += 0.2;
  if (semMatches.size > 0) confidence += 0.15;
  if (applicableBranches.length > 0 || /\ball\s+branch/i.test(combined)) {
    confidence += 0.1;
  }
  if (deadlines.length > 0 || noticeType === 'circular') confidence += 0.05;
  if (REGULAR_PATTERN.test(combined)) confidence -= 0.2;

  const clamped = Math.max(0, Math.min(1, Number(confidence.toFixed(2))));
  const shouldQuarantine = clamped < 0.85;

  return {
    isArrears: true,
    noticeType,
    applicableSemesters: Array.from(semMatches).sort((a, b) => a - b),
    applicableBranches,
    deadlines: deadlines.slice(0, 5),
    relatedSubjectCodes: subjectCodes,
    confidence: clamped,
    shouldQuarantine,
    quarantineReason: shouldQuarantine
      ? `Arrears classification confidence (${clamped}) below auto-verify threshold (0.85)`
      : null,
  };
}
