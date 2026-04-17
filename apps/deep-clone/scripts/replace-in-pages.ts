import contentfulManagement from 'contentful-management';
import type { EntryProps } from 'contentful-management';
import * as dotenv from 'dotenv';

dotenv.config();

// ─── Config ──────────────────────────────────────────────────────────────────

const CF_SPACE_ID = process.env['CF_SPACE_ID'];
const CF_ENVIRONMENT_ID = process.env['CF_ENVIRONMENT_ID'] ?? 'development';
const CF_CMA_TOKEN = process.env['CF_CMA_TOKEN'];

const CLIENT = 'cvshealth-mainland';
const CLIENT_FIELD = 'clientName'; // 'client' in master, 'clientName' in development
const CLIENT_DETAILS_URL_SLUG = 'cvshealth-mainland';

const REPLACEMENTS: [string, string][] = [
  ['cvshealth-mainland', 'test'],
];

const PAGE_SKIP_FIELDS: string[] = [];
const CLIENT_DETAILS_SKIP_FIELDS: string[] = [];

// ─── CLI args ───────────────────────────────────────────────────────────────

const DRY_RUN = process.argv.includes('--dry-run');
const ENTRY_FLAG_INDEX = process.argv.indexOf('--entry');
const TEST_ENTRY_ID = ENTRY_FLAG_INDEX !== -1 ? process.argv[ENTRY_FLAG_INDEX + 1] : undefined;

// ─── Rate-limit helper ──────────────────────────────────────────────────────

async function withRetry<T>(fn: () => Promise<T>, maxRetries = 5): Promise<T> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error: any) {
      if (error?.status === 429 && attempt < maxRetries) {
        const wait = (attempt + 1) * 1500;
        console.warn(`  Rate limited, waiting ${wait}ms…`);
        await new Promise((r) => setTimeout(r, wait));
      } else {
        throw error;
      }
    }
  }
  throw new Error('Unreachable');
}

// ─── String replacement ─────────────────────────────────────────────────────

function replaceStrings(obj: unknown, from: string, to: string): unknown {
  if (obj == null) return obj;
  if (typeof obj === 'string') return obj.split(from).join(to);
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) obj[i] = replaceStrings(obj[i], from, to);
    return obj;
  }
  if (typeof obj === 'object') {
    for (const key of Object.keys(obj)) {
      const val = (obj as Record<string, unknown>)[key];
      if (val !== undefined) {
        (obj as Record<string, unknown>)[key] = replaceStrings(val, from, to);
      }
    }
  }
  return obj;
}

function applyReplacements(obj: unknown, replacements: [string, string][]): unknown {
  for (const [from, to] of replacements) {
    obj = replaceStrings(obj, from, to);
  }
  return obj;
}

// ─── Entry traversal ────────────────────────────────────────────────────────
// Walks all linked entries recursively (including rich text embedded entries).

function isEntryLink(value: any): boolean {
  return value?.sys?.type === 'Link' && value?.sys?.linkType === 'Entry';
}

async function collectLinkedEntries(
  environment: any,
  entryId: string,
  visited: Map<string, EntryProps>,
  skipFields: string[],
): Promise<void> {
  if (visited.has(entryId)) return;

  let entry: EntryProps;
  try {
    entry = await withRetry(() => environment.getEntry(entryId));
  } catch {
    return; // deleted or inaccessible
  }

  visited.set(entryId, entry);

  for (const fieldName in entry.fields) {
    if (skipFields.includes(fieldName)) continue;
    const field = entry.fields[fieldName];
    for (const locale in field) {
      await inspectFieldValue(environment, field[locale], visited, skipFields);
    }
  }
}

async function inspectFieldValue(
  environment: any,
  value: any,
  visited: Map<string, EntryProps>,
  skipFields: string[],
): Promise<void> {
  if (!value) return;

  if (isEntryLink(value)) {
    await collectLinkedEntries(environment, value.sys.id, visited, skipFields);
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      await inspectFieldValue(environment, item, visited, skipFields);
    }
    return;
  }

  if (typeof value === 'object') {
    for (const v of Object.values(value)) {
      await inspectFieldValue(environment, v, visited, skipFields);
    }
  }
}

// ─── In-place update ────────────────────────────────────────────────────────

async function updateEntry(environment: any, entry: EntryProps, replacements: [string, string][]): Promise<boolean> {
  const originalFields = JSON.stringify(entry.fields);
  const fields = JSON.parse(originalFields);

  applyReplacements(fields, replacements);

  if (JSON.stringify(fields) === originalFields) {
    return false; // nothing changed
  }

  console.log(`    → ${entry.sys.contentType.sys.id} ${entry.sys.id}`);

  if (DRY_RUN) {
    return true;
  }

  await withRetry(async () => {
    const latest = await environment.getEntry(entry.sys.id);
    latest.fields = fields;
    await latest.update();
  });

  return true;
}

// ─── Fetch pages ────────────────────────────────────────────────────────────

async function fetchClientPages(environment: any, client: string, clientField: string): Promise<EntryProps[]> {
  const entries: EntryProps[] = [];
  const limit = 100;
  let skip = 0;

  while (true) {
    const response = await withRetry(() =>
      environment.getEntries({
        content_type: 'page',
        [`fields.${clientField}`]: client,
        skip,
        limit,
      }),
    );
    entries.push(...response.items);
    if (entries.length >= response.total) break;
    skip += limit;
  }

  return entries;
}

async function fetchClientDetails(environment: any, urlSlug: string): Promise<EntryProps[]> {
  const entries: EntryProps[] = [];
  const limit = 100;
  let skip = 0;

  while (true) {
    const response = await withRetry(() =>
      environment.getEntries({
        content_type: 'clientDetails',
        'fields.urlSlug': urlSlug,
        skip,
        limit,
      }),
    );
    entries.push(...response.items);
    if (entries.length >= response.total) break;
    skip += limit;
  }

  return entries;
}

// ─── Seed processing ────────────────────────────────────────────────────────

async function processSeedEntries(
  environment: any,
  seeds: EntryProps[],
  replacements: [string, string][],
  skipFields: string[],
  label: string,
): Promise<number> {
  let totalUpdated = 0;

  for (const seed of seeds) {
    const displayTitle = seed.fields['name']?.['en-US'] ?? seed.sys.id;
    console.log(`Processing ${label}: ${displayTitle} (${seed.sys.id})`);

    try {
      const visited = new Map<string, EntryProps>();
      await collectLinkedEntries(environment, seed.sys.id, visited, skipFields);
      console.log(`  Found ${visited.size} entries (${label} + nested)`);

      let updatedCount = 0;
      for (const entry of visited.values()) {
        const changed = await updateEntry(environment, entry, replacements);
        if (changed) updatedCount++;
      }

      totalUpdated += updatedCount;
      console.log(`  ${DRY_RUN ? 'Would update' : 'Updated'} ${updatedCount} entries\n`);
    } catch (error) {
      console.error(`  Failed on ${seed.sys.id}:`, error);
    }
  }

  return totalUpdated;
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main() {
  if (!CF_SPACE_ID || !CF_CMA_TOKEN) {
    console.error('Missing required env vars. Fill in .env: CF_SPACE_ID, CF_CMA_TOKEN');
    process.exit(1);
  }

  if (REPLACEMENTS.length === 0) {
    console.error('No replacements configured. Fill in the REPLACEMENTS array before running.');
    process.exit(1);
  }

  if (DRY_RUN) {
    console.log('*** DRY RUN — no entries will be modified ***\n');
  }

  const mgmtClient = contentfulManagement.createClient({ accessToken: CF_CMA_TOKEN });
  const space = await mgmtClient.getSpace(CF_SPACE_ID);
  const environment = await space.getEnvironment(CF_ENVIRONMENT_ID);

  let totalUpdated = 0;

  if (TEST_ENTRY_ID) {
    console.log(`Single-entry mode: ${TEST_ENTRY_ID}\n`);
    const entry = await withRetry(() => environment.getEntry(TEST_ENTRY_ID));
    const contentTypeId = entry.sys.contentType.sys.id;

    if (contentTypeId !== 'page' && contentTypeId !== 'homePage' && contentTypeId !== 'clientDetails') {
      console.error(`Unsupported content type "${contentTypeId}". Expected "page", "homePage", or "clientDetails".`);
      process.exit(1);
    }

    const skipFields = contentTypeId === 'clientDetails' ? CLIENT_DETAILS_SKIP_FIELDS : PAGE_SKIP_FIELDS;
    totalUpdated += await processSeedEntries(environment, [entry], REPLACEMENTS, skipFields, contentTypeId);
  } else {
    const pageEntries = await fetchClientPages(environment, CLIENT, CLIENT_FIELD);
    console.log(`Found ${pageEntries.length} page entries with ${CLIENT_FIELD}="${CLIENT}"\n`);
    totalUpdated += await processSeedEntries(environment, pageEntries, REPLACEMENTS, PAGE_SKIP_FIELDS, 'page');

    const clientDetailsEntries = await fetchClientDetails(environment, CLIENT_DETAILS_URL_SLUG);
    console.log(`Found ${clientDetailsEntries.length} clientDetails entries with urlSlug="${CLIENT_DETAILS_URL_SLUG}"\n`);
    totalUpdated += await processSeedEntries(
      environment,
      clientDetailsEntries,
      REPLACEMENTS,
      CLIENT_DETAILS_SKIP_FIELDS,
      'clientDetails',
    );
  }

  console.log(`Done. ${DRY_RUN ? 'Would update' : 'Updated'} ${totalUpdated} entries total.`);
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});