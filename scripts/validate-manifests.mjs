import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const requiredDirs = [
  'catalog',
  'manifests/gtu/question-papers',
  'manifests/gtu/timetables',
  'manifests/gtu/arrears',
  'manifests/gtu/syllabus',
  'manifests/gtu/circulars',
  'manifests/gtu/notifications',
  'schemas',
  'ingestion/sources',
  'ingestion/parsers',
  'ingestion/validators',
];

for (const dir of requiredDirs) {
  const full = path.join(root, dir);
  if (!fs.existsSync(full)) {
    throw new Error(`Missing required content-repo directory: ${dir}`);
  }
}

for (const file of fs.readdirSync(path.join(root, 'schemas'))) {
  if (file.endsWith('.json')) {
    JSON.parse(fs.readFileSync(path.join(root, 'schemas', file), 'utf8'));
  }
}

for (const file of fs.readdirSync(path.join(root, 'catalog'))) {
  if (file.endsWith('.json')) {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, 'catalog', file), 'utf8'));
    if (!Array.isArray(parsed)) {
      throw new Error(`Catalog file ${file} must contain a JSON array`);
    }
  }
}

console.log('Content repository structure, schemas, and catalogs validated.');
