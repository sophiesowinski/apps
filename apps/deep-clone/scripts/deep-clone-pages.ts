import contentfulManagement from 'contentful-management';
import type { EntryProps } from 'contentful-management';
import * as dotenv from 'dotenv';
import EntryCloner from '../src/utils/EntryCloner';

dotenv.config();

// ─── Config ──────────────────────────────────────────────────────────────────

const CF_SPACE_ID = process.env['CF_SPACE_ID'];
const CF_ENVIRONMENT_ID = process.env['CF_ENVIRONMENT_ID'] ?? 'master';
const CF_CMA_TOKEN = process.env['CF_CMA_TOKEN'];

const SOURCE_CLIENT = 'cvshealth-mainland-u30';
const TARGET_CLIENT = 'cvshealth-retail-and-distribution-center-u30';
const CLIENT_FIELD = 'client'; // 'client' in master, 'clientName' in development

// ─── CMA adapter ─────────────────────────────────────────────────────────────
// Wraps the Node SDK environment to match the CMAClient interface EntryCloner expects.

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

function createCmaAdapter(environment: any) {
  return {
    entry: {
      get: ({ entryId }: { entryId: string }) =>
        withRetry(() => environment.getEntry(entryId)),
      create: ({ contentTypeId }: { contentTypeId: string }, data: any) =>
        withRetry(() => environment.createEntry(contentTypeId, data)),
      update: async ({ entryId }: { entryId: string }, data: any) =>
        withRetry(async () => {
          const entry = await environment.getEntry(entryId);
          Object.assign(entry.fields, data.fields);
          entry.sys = { ...entry.sys, version: data.sys.version };
          return entry.update();
        }),
    },
    contentType: {
      get: ({ contentTypeId }: { contentTypeId: string }) =>
        withRetry(() => environment.getContentType(contentTypeId)),
    },
  };
}

// ─── Post-clone field modifications ──────────────────────────────────────────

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

function applyMultipleReplacements(obj: unknown, replacements: [string, string][]): unknown {
  for (const [from, to] of replacements) {
    obj = replaceStrings(obj, from, to);
  }
  return obj;
}

async function applyPageFieldModifications(environment: any, clonedEntry: EntryProps): Promise<void> {
  const entry = await environment.getEntry(clonedEntry.sys.id);

  // Work on a plain copy to avoid SDK setter side effects
  const fields = JSON.parse(JSON.stringify(entry.fields));

  replaceStrings(fields, SOURCE_CLIENT, TARGET_CLIENT);

  if (fields[CLIENT_FIELD]) {
    for (const locale in fields[CLIENT_FIELD]) {
      fields[CLIENT_FIELD][locale] = TARGET_CLIENT;
    }
  }

  entry.fields = fields;
  await entry.update();
}

async function applyClientDetailsFieldModifications(environment: any, clonedEntry: EntryProps): Promise<void> {
  const entry = await environment.getEntry(clonedEntry.sys.id);

  const fields = JSON.parse(JSON.stringify(entry.fields));

  const replacements: [string, string][] = [
    ['cvshealth-mainland-u30', 'cvshealth-retail-and-distribution-center-u30'],
    ['CVSHealth Mainland U30', 'cvshealth-retail-and-distribution-center-u30'],
    ['CVS Mainland U30', 'cvshealth-retail-and-distribution-center-u30'],
    ['Mainland U30', 'cvshealth-retail-and-distribution-center-u30'],
  ];
  applyMultipleReplacements(fields, replacements);

  entry.fields = fields;
  await entry.update();
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function fetchAllEntries(environment: any, contentType: string): Promise<EntryProps[]> {
  const entries: EntryProps[] = [];
  const limit = 100;
  let skip = 0;

  while (true) {
    const response = await environment.getEntries({ content_type: contentType, skip, limit });
    entries.push(...response.items);
    if (entries.length >= response.total) break;
    skip += limit;
  }

  return entries;
}

// ─── Page cloning ────────────────────────────────────────────────────────────

async function clonePages(environment: any, cma: any) {
  const allPageEntries = await fetchAllEntries(environment, 'page');

  const pageEntries = allPageEntries.filter((entry: EntryProps) => {
    const clientField = entry.fields[CLIENT_FIELD];
    if (!clientField) return false;
    return Object.values(clientField).some((v) => v === SOURCE_CLIENT);
  });

  console.log(`Found ${pageEntries.length} page entries with ${CLIENT_FIELD}="${SOURCE_CLIENT}"\n`);

  const noop = () => {};

    // for (const entry of pageEntries.slice(0, 1)) {
  for (const entry of pageEntries) {
    const displayTitle = entry.fields['name']?.['en-US'] ?? entry.sys.id;
    console.log(`Cloning page: ${displayTitle} (${entry.sys.id})`);
    try {
      const cloner = new EntryCloner(
        cma as any,
        { cloneText: '', cloneTextBefore: true, automaticRedirect: false },
        entry.sys.id,
        noop,
        noop,
        noop,
        ['siderailNavigation'],
      );
      const clonedEntry = await cloner.cloneEntry();
      const allClones = cloner.getClonedEntries();
      console.log(`  → clone created: ${clonedEntry.sys.id} (${allClones.length} total entries)`);

      for (const clone of allClones) {
        await applyPageFieldModifications(environment, clone);
      }
      console.log(`  → field modifications applied to all clones\n`);
    } catch (error) {
      console.error(`  ✗ Failed to clone ${entry.sys.id}:`, error);
    }
  }
}

// ─── Client details cloning ──────────────────────────────────────────────────

async function cloneClientDetails(environment: any, cma: any) {
  const allEntries = await fetchAllEntries(environment, 'clientDetails');

  const matchingEntries = allEntries.filter((entry: EntryProps) => {
    const urlSlug = entry.fields['urlSlug'];
    if (!urlSlug) return false;
    return Object.values(urlSlug).some((v) => v === 'cvshealth-mainland-u30');
  });

  console.log(`Found ${matchingEntries.length} clientDetails entries with urlSlug="cvshealth-mainland-u30"\n`);

  const noop = () => {};

  for (const entry of matchingEntries) {
    const displayTitle = entry.fields['name']?.['en-US'] ?? entry.sys.id;
    console.log(`Cloning clientDetails: ${displayTitle} (${entry.sys.id})`);
    try {
      const cloner = new EntryCloner(
        cma as any,
        { cloneText: '', cloneTextBefore: true, automaticRedirect: false },
        entry.sys.id,
        noop,
        noop,
        noop,
      );
      const clonedEntry = await cloner.cloneEntry();
      const allClones = cloner.getClonedEntries();
      console.log(`  → clone created: ${clonedEntry.sys.id} (${allClones.length} total entries)`);

      for (const clone of allClones) {
        await applyClientDetailsFieldModifications(environment, clone);
      }
      console.log(`  → field modifications applied to all clones\n`);
    } catch (error) {
      console.error(`  ✗ Failed to clone ${entry.sys.id}:`, error);
    }
  }
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  if (!CF_SPACE_ID || !CF_CMA_TOKEN) {
    console.error('Missing required env vars. Fill in .env: CF_SPACE_ID, CF_CMA_TOKEN');
    process.exit(1);
  }

  const client = contentfulManagement.createClient({ accessToken: CF_CMA_TOKEN });
  const space = await client.getSpace(CF_SPACE_ID);
  const environment = await space.getEnvironment(CF_ENVIRONMENT_ID);
  const cma = createCmaAdapter(environment);

  console.log('=== Cloning page entries ===\n');
  await clonePages(environment, cma);

  // console.log('=== Cloning clientDetails entries ===\n');
  // await cloneClientDetails(environment, cma);

  console.log('Done.');
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});