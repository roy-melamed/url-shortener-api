import { writeFile } from 'node:fs/promises';
import { format } from 'prettier';
import { canonical, generateRuntimeOpenApi } from '../tests/contract/offline-generator.ts';

const text = await format(JSON.stringify(canonical(await generateRuntimeOpenApi())), {
  parser: 'json',
  printWidth: 100,
});
if (process.argv.slice(2).join(' ') === '--write')
  await writeFile('tests/contract/openapi.json', text, 'utf8');
else if (process.argv.length === 2) process.stdout.write(text);
else throw new Error('Usage: generate-openapi [--write]');
