import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

function load(path, globals = {}) {
  const module = { exports: {} };
  const source = readFileSync(path, 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;

  vm.runInNewContext(compiled, {
    module,
    exports: module.exports,
    Error,
    ...globals,
  });

  return module.exports;
}

const endpoints = [
  'invite',
  'accept',
  'invite/preview',
];

for (const endpoint of endpoints) {
  test(`retired calendar ${endpoint} returns 410 without external dependencies`, async () => {
    const imports = [];

    const route = load(
      `src/app/api/co-parenting/${endpoint}/route.ts`,
      {
        require(name) {
          imports.push(name);
          assert.equal(name, 'next/server');
          return {
            NextResponse: {
              json: Response.json.bind(Response),
            },
          };
        },
      }
    );

    for (const body of [
      '{}',
      '{"email":"parent@example.invalid"}',
      '{"token":"legacy-token"}',
      'invalid-json',
    ]) {
      const response = await route.POST(new Request(
        `https://example.invalid/api/co-parenting/${endpoint}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
        }
      ));

      assert.equal(response.status, 410);
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
      assert.deepEqual(await response.json(), {
        error: 'The shared calendar is no longer available in Dad Health.',
      });
    }

    assert.deepEqual(imports, ['next/server']);
  });
}
