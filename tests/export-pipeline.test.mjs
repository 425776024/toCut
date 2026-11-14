import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createProject, addAsset, ticks } from '../packages/core/project.mjs';

const bundled = await build({
  entryPoints: ['packages/render/export.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  logLevel: 'silent',
  plugins: [
    {
      name: 'export-lifecycle',
      setup(api) {
        api.onResolve(
          { filter: /^(mediabunny|\.\/renderer|\.\/audio-encoder|\.\.\/media\/browser)$/ },
          ({ path }) => ({ path, namespace: 'fixture' })
        );
        api.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({
          contents: {
            mediabunny: `
        const f=()=>globalThis.__exportPipeline;
        export class Quality {constructor(config){this.config=config}}
        export const canEncodeVideo=()=>f().probe('video');
        export const canEncodeAudio=()=>f().probe('audio');
        export class Mp4OutputFormat {} export class WebMOutputFormat {} export class StreamTarget {}
        export class AudioSample {}
        export class CanvasSource {
          constructor(canvas,config){this.canvas=canvas;this.config=config}
          async add(time){const snapshot=this.canvas.frame;f().snapshots.push(snapshot);
            await f().encode(snapshot);this.config.onEncodedPacket();}
          close(){f().closed++}
        }
        export class Output {
          addVideoTrack(){} addAudioTrack(){} async start(){}
          async cancel(){f().cancelled++} async finalize(){f().finalized++}
        }`,
            './renderer': `export class SceneRenderer {
        constructor(canvas){this.canvas=canvas}
        async render(project,time,w,h,signal){
          const f=globalThis.__exportPipeline;f.active++;f.maxActive=Math.max(f.maxActive,f.active);
          try{await f.render(time,signal);this.canvas.frame=time}finally{f.active--}
        }
        async readPixels(){return new Uint8Array([this.canvas.frame/12000])}
        dispose(){const f=globalThis.__exportPipeline;f.activeAtDispose=f.active;f.disposed++}
      }`,
            './audio-encoder': `export const calibrateAacEncoder=async()=>({delay:0});
        export class TimedAudioPacketSource {} export class TimedOpusSource {} export class GaplessAacSource {}`,
            '../media/browser': `export const sharedMediaEngine={async *mixAudio(){}}`
          }[path]
        }));
      }
    }
  ]
});
const { exportProject, encodingProfile } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64')
);
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};
function setup(t) {
  const project = createProject('Pipeline');
  project.frameRate = { numerator: 10, denominator: 1 };
  addAsset(project, {
    id: 'v',
    name: 'v',
    path: 'v.mp4',
    kind: 'video',
    ...project.canvas,
    duration: ticks(0.4),
    size: 1,
    hasAudio: false
  });
  const f = {
    snapshots: [],
    closed: 0,
    cancelled: 0,
    finalized: 0,
    disposed: 0,
    active: 0,
    maxActive: 0,
    activeAtDispose: -1,
    async probe() {
      return true;
    },
    async render() {},
    async encode() {}
  };
  for (const [key, value] of Object.entries({
    __exportPipeline: f,
    OffscreenCanvas: class {
      constructor(w, h) {
        this.width = w;
        this.height = h;
      }
    },
    navigator: { userAgent: 'Chrome' }
  })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => (old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]));
  }
  const controller = new AbortController();
  const callbacks = {
    async configure() {},
    async write() {},
    async audio() {},
    async frame() {},
    progress() {}
  };
  return {
    f,
    project,
    controller,
    callbacks,
    run: (local = false) => exportProject(project, 'mp4', {}, callbacks, controller.signal, local)
  };
}

test('video and audio capability probes run concurrently', async (t) => {
  const { f, project } = setup(t);
  project.assets[0].hasAudio = true;
  const probes = [],
    gate = deferred();
  f.probe = async (type) => {
    probes.push(type);
    if (probes.length === 2) gate.resolve();
    await gate.promise;
    return true;
  };
  assert.equal((await encodingProfile(project, 'mp4')).encoding, 'browser');
  assert.deepEqual(probes, ['video', 'audio']);
});

test('one next picture is prepared during encoder backpressure, preserving snapshots and order', async (t) => {
  const { f, run } = setup(t);
  const gate = deferred(),
    prepared = deferred();
  f.render = async (time) => {
    if (time === 12000) prepared.resolve();
  };
  f.encode = async (time) => {
    if (time === 0) await gate.promise;
  };
  const exporting = run();
  await prepared.promise;
  assert.deepEqual(f.snapshots, [0], 'no second add before the first add releases backpressure');
  assert.equal(f.finalized, 0);
  gate.resolve();
  assert.equal((await exporting).frames, 4);
  assert.deepEqual(f.snapshots, [0, 12000, 24000, 36000]);
  assert.equal(f.maxActive, 1);
  assert.equal(f.activeAtDispose, 0);
  assert.equal(f.finalized, 1);
});

test('configuration failure aborts and joins the in-flight first frame before disposal', async (t) => {
  const { f, callbacks, run } = setup(t);
  let firstStarted = false;
  f.render = async (_time, signal) => {
    firstStarted = true;
    await new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    );
  };
  callbacks.configure = async () => {
    assert.equal(firstStarted, true);
    throw Error('sink rejected');
  };
  await assert.rejects(run(), /sink rejected/);
  assert.equal(f.activeAtDispose, 0);
  assert.equal(f.disposed, 1);
});

test('encoder failure cancels the next frame and closes resources', async (t) => {
  const { f, run } = setup(t);
  f.render = async (time, signal) => {
    if (time === 12000)
      await new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      );
  };
  f.encode = async () => {
    throw Error('encode failed');
  };
  await assert.rejects(run(), /encode failed/);
  assert.equal(f.activeAtDispose, 0);
  assert.equal(f.closed, 1);
  assert.ok(f.cancelled > 0);
});

test('a prepared-frame error fails export without submitting the previous picture twice', async (t) => {
  const { f, run } = setup(t);
  f.render = async (time) => {
    if (time === 12000) throw Error('decode failed');
  };
  await assert.rejects(run(), /decode failed/);
  assert.deepEqual(f.snapshots, [0]);
  assert.equal(f.finalized, 0);
  assert.equal(f.activeAtDispose, 0);
});

test('an already cancelled export does not start preparation or capability probes', async (t) => {
  const { f, controller, run } = setup(t);
  controller.abort();
  f.render = async () => assert.fail('render after cancellation');
  f.probe = async () => assert.fail('probe after cancellation');
  await assert.rejects(run(), { name: 'AbortError' });
  assert.equal(f.disposed, 1);
});

test('the local raw-frame fallback keeps ordered frame readback', async (t) => {
  const { f, run, callbacks } = setup(t);
  f.probe = async () => false;
  const frames = [];
  callbacks.frame = async (index, data) => frames.push([index, data[0]]);
  assert.equal((await run(true)).encoding, 'frames-with-pcm');
  assert.deepEqual(frames, [
    [0, 0],
    [1, 1],
    [2, 2],
    [3, 3]
  ]);
  assert.equal(f.activeAtDispose, 0);
});
