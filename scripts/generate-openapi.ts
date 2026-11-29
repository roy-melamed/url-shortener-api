import { writeFile } from 'node:fs/promises';
import { format } from 'prettier';
import { canonical, generateRuntimeOpenApi } from '../tests/contract/offline-generator.ts';

const args = process.argv.slice(2);
if (
  args.some((arg) => !['--write', '--accounts'].includes(arg)) ||
  new Set(args).size !== args.length
)
  throw new Error('Usage: generate-openapi [--accounts] [--write]');
const profile = args.includes('--accounts') ? 'accounts' : 'default';
const text = await format(
  JSON.stringify(canonical(await generateRuntimeOpenApi(undefined, profile))),
  {
    parser: 'json',
    printWidth: 100,
  },
);
if (args.includes('--write'))
  await writeFile(
    profile === 'accounts' ? 'tests/contract/openapi.accounts.json' : 'tests/contract/openapi.json',
    text,
    'utf8',
  );
else process.stdout.write(text);
