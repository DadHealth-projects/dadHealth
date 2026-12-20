import assert from 'node:assert/strict';
import { File } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import sharp from 'sharp';
import ts from 'typescript';

const source = await readFile(new URL('../src/app/api/profile/photo/route.ts', import.meta.url), 'utf8');
const route = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
} }).outputText;

function harness(user = { id: 'owner', user_metadata: { preserved: true } }) {
  const writes = [];
  const auth = { getUser: async () => ({ data: { user } }), admin: {
    updateUserById: async (...args) => writes.push(['metadata', ...args]),
  } };
  const admin = {
    auth,
    storage: { from: bucket => ({
      upload: async (...args) => { writes.push([bucket, ...args]); return {}; },
      getPublicUrl: path => ({ data: { publicUrl: 'https://fixture.invalid/' + path } }),
    }) },
    from: table => ({ update: data => ({ eq: async (...filter) => {
      writes.push([table, data, ...filter]);
      return {};
    } }) }),
  };
  const dependencies = {
    sharp,
    'next/server': { NextResponse: { json: (body, { status = 200 } = {}) => ({ body, status }) } },
    '@/utils/supabase/admin': { createAdminSupabaseClient: () => admin },
    '@/utils/supabase/server': { createServerSupabaseClient: async () => ({ auth }) },
  };
  const exports = {};
  vm.runInNewContext(route, { exports, File, Buffer, require: id => dependencies[id] });
  const post = photo => exports.POST({
    headers: new Headers({ authorization: 'Bearer fixture' }),
    formData: async () => new Map([['photo', photo], ['user_id', 'other']]),
  });
  return { post, writes };
}

const image = () => sharp({ create: { width: 12, height: 8, channels: 3, background: 'blue' } });

test('actual JPEG, PNG and HEIF content is converted to an owner-scoped 800px JPEG independently of MIME', async () => {
  assert.match(source, /\.jpeg\(\{\s*quality: 84/);
  for (const [format, type] of [['jpeg', 'application/octet-stream'], ['png', 'text/plain'], ['avif', '']]) {
    // AVIF is a HEIF container supported by the bundled Sharp codecs.
    const bytes = await image().toFormat(format).toBuffer();
    if (format === 'avif') assert.equal((await sharp(bytes).metadata()).format, 'heif');
    const { post, writes } = harness();
    const { status, body } = await post(new File([bytes], 'photo.bin', { type }));
    assert.equal(status, 200);
    assert.match(body.avatar_url, /^https:\/\/fixture\.invalid\/owner\/avatar\.jpg\?v=\d+$/);
    assert.equal(writes.length, 3);
    const [bucket, path, output, options] = writes[0];
    assert.equal(bucket, 'profile-photos');
    assert.equal(path, 'owner/avatar.jpg');
    assert.equal(options.upsert, true);
    assert.equal(options.contentType, 'image/jpeg');
    const meta = await sharp(output).metadata();
    assert.deepEqual([meta.format, meta.width, meta.height], ['jpeg', 800, 800]);
    const [table, update, column, owner] = writes[1];
    assert.deepEqual([table, column, owner], ['user_profile', 'user_id', 'owner']);
    assert.equal(update.avatar_url, body.avatar_url);
    assert.equal(writes[2][1], 'owner');
    assert.deepEqual({ ...writes[2][2].user_metadata }, { preserved: true, dadhealth_avatar_url: body.avatar_url });
  }
});

test('authentication, size, detected format and processing errors remain distinct and prevent writes', async () => {
  const signedOut = harness(null);
  assert.equal((await signedOut.post(null)).status, 401);
  assert.equal(signedOut.writes.length, 0);
  const { post, writes } = harness();
  const limit = 20 * 1024 * 1024;
  const file = bytes => new File([bytes], 'photo.jpg', { type: 'image/jpeg' });
  for (const [input, expectedStatus, code] of [
    [null, 400, 'missing_photo'],
    [file(''), 400, 'invalid_image'],
    [file(Buffer.alloc(limit + 1)), 413, 'photo_too_large'],
    [file(Buffer.alloc(limit)), 422, 'image_processing_failed'],
    [file(await image().webp().toBuffer()), 415, 'unsupported_detected_image_format'],
  ]) {
    const { status, body } = await post(input);
    assert.deepEqual([status, body.error], [expectedStatus, code]);
  }
  assert.deepEqual(writes, []);
});
