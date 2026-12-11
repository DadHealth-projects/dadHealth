import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const route = readFileSync(
  new URL('../src/app/api/milestones/[id]/photo/route.ts', import.meta.url),
  'utf8'
);

const helper = readFileSync(
  new URL('../src/lib/milestonePhotos.ts', import.meta.url),
  'utf8'
);

function compile(source) {
  return ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
}

const helperModule = { exports: {} };

vm.runInNewContext(compile(helper), {
  exports: helperModule.exports,
  module: helperModule,
});

const owner = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const milestoneId = '33333333-3333-4333-8333-333333333333';
const path = owner + '/' + milestoneId + '.jpg';

function setup(options = {}) {
  const calls = {
    reads: [],
    uploads: [],
    removals: [],
    updates: [],
  };

  const row = {
    id: milestoneId,
    user_id: options.rowOwner ?? owner,
    photo_url: path,
  };

  const admin = {
    auth: {
      async getUser() {
        return {
          data: {
            user: options.unauthenticated ? null : { id: owner },
          },
        };
      },
    },

    from(table) {
      assert.equal(table, 'milestones');

      const filters = {};
      let update;

      const query = {
        select() {
          return query;
        },
        update(values) {
          update = values;
          return query;
        },
        eq(key, value) {
          filters[key] = value;
          return query;
        },
        async maybeSingle() {
          calls.reads.push({ ...filters });
          return {
            data: filters.id === row.id &&
              filters.user_id === row.user_id ? row : null,
            error: null,
          };
        },
        then(resolve, reject) {
          calls.updates.push({
            values: update,
            filters: { ...filters },
          });

          return Promise.resolve({
            error: options.updateError ? { message: 'failed' } : null,
          }).then(resolve, reject);
        },
      };

      return query;
    },

    storage: {
      from(bucket) {
        assert.equal(bucket, 'milestone-photos');

        return {
          async upload(key, bytes, settings) {
            calls.uploads.push({ key, bytes, settings });
            return {
              error: options.uploadError ? { message: 'failed' } : null,
            };
          },
          async remove(keys) {
            calls.removals.push(Array.from(keys));
            return {
              error: options.removeError ? { message: 'failed' } : null,
            };
          },
          getPublicUrl() {
            assert.fail('Milestone photos must not generate public URLs');
          },
        };
      },
    },
  };

  const image = {
    rotate() { return image; },
    resize() { return image; },
    jpeg() { return image; },
    async toBuffer() { return Buffer.from('synthetic-image'); },
  };

  const dependencies = {
    'next/server': {
      NextResponse: {
        json(body, options = {}) {
          return Response.json(body, {
            status: options.status ?? 200,
          });
        },
      },
    },
    sharp: () => image,
    '@/utils/supabase/admin': {
      createAdminSupabaseClient: () => admin,
    },
    '@/utils/supabase/server': {
      createServerSupabaseClient: async () => admin,
    },
    '@/lib/native-subscriptions/store': {
      async getSubscriptionSummary() {
        if (options.subscriptionError) throw new Error('unavailable');
        return { isPro: !options.free };
      },
    },
    '@/lib/milestonePhotos': helperModule.exports,
  };

  const module = { exports: {} };

  vm.runInNewContext(compile(route), {
    module,
    exports: module.exports,
    Buffer,
    File,
    require(name) {
      assert.ok(
        Object.hasOwn(dependencies, name),
        'Unexpected dependency: ' + name
      );
      return dependencies[name];
    },
  });

  const request = {
    headers: new Headers({ authorization: 'Bearer synthetic-token' }),
    async formData() {
      const form = new FormData();

      if (!options.missingPhoto) {
        form.append(
          'photo',
          new File(['synthetic'], 'photo.jpg', {
            type: 'image/jpeg',
          })
        );
      }

      return form;
    },
  };

  const context = {
    params: Promise.resolve({ id: milestoneId }),
  };

  return {
    calls,
    post: () => module.exports.POST(request, context),
    remove: () => module.exports.DELETE(request, context),
  };
}

test('upload persists and returns only the canonical owner path', async () => {
  const { post, calls } = setup();
  const response = await post();

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { photo_url: path });
  assert.equal(calls.uploads.length, 1);
  assert.equal(calls.uploads[0].key, path);
  assert.equal(calls.uploads[0].settings.upsert, true);
  assert.equal(calls.uploads[0].settings.contentType, 'image/jpeg');
  assert.equal(calls.updates.length, 1);
  assert.equal(calls.updates[0].values.photo_url, path);
  assert.equal(calls.updates[0].filters.user_id, owner);
  assert.equal(calls.updates[0].filters.id, milestoneId);
});

test('replacement preserves the same canonical object path', async () => {
  const { post, calls } = setup();

  assert.equal((await post()).status, 200);
  assert.equal((await post()).status, 200);

  assert.equal(calls.uploads.length, 2);
  assert.ok(calls.uploads.every(item => item.key === path));
  assert.ok(calls.updates.every(item => item.values.photo_url === path));
});

for (const [name, options, status] of [
  ['unauthenticated user', { unauthenticated: true }, 401],
  ['Free user', { free: true }, 403],
  ['unavailable entitlement', { subscriptionError: true }, 503],
  ['another owner milestone', { rowOwner: other }, 404],
]) {
  test(name + ' cannot upload or delete photos', async () => {
    const { post, remove, calls } = setup(options);

    assert.equal((await post()).status, status);
    assert.equal((await remove()).status, status);

    assert.equal(calls.uploads.length, 0);
    assert.equal(calls.removals.length, 0);
    assert.equal(calls.updates.length, 0);
  });
}

test('missing photo is rejected without storage writes', async () => {
  const { post, calls } = setup({ missingPhoto: true });

  assert.equal((await post()).status, 400);
  assert.equal(calls.uploads.length, 0);
  assert.equal(calls.updates.length, 0);
});

test('failed upload does not update the milestone reference', async () => {
  const { post, calls } = setup({ uploadError: true });

  assert.equal((await post()).status, 500);
  assert.equal(calls.updates.length, 0);
});

test('failed database update is not reported as successful upload', async () => {
  const { post, calls } = setup({ updateError: true });

  assert.equal((await post()).status, 500);
  assert.equal(calls.uploads.length, 1);
  assert.equal(calls.updates.length, 1);
});

test('delete removes only the owned canonical object and clears its reference', async () => {
  const { remove, calls } = setup();
  const response = await remove();

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.deepEqual(calls.removals, [[path]]);
  assert.equal(calls.updates.length, 1);
  assert.equal(calls.updates[0].values.photo_url, null);
  assert.equal(calls.updates[0].filters.user_id, owner);
  assert.equal(calls.updates[0].filters.id, milestoneId);
});

test('failed storage deletion preserves the database reference', async () => {
  const { remove, calls } = setup({ removeError: true });

  assert.equal((await remove()).status, 500);
  assert.equal(calls.updates.length, 0);
});

test('failed database update is not reported as successful deletion', async () => {
  const { remove, calls } = setup({ updateError: true });

  assert.equal((await remove()).status, 500);
  assert.equal(calls.removals.length, 1);
  assert.equal(calls.updates.length, 1);
});
