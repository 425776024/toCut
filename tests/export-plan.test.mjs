import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createProject, addAsset, addText, splitItem, ticks } from '../packages/core/project.mjs';

const bundle = await build({
  entryPoints: ['packages/render/export-plan.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  logLevel: 'silent'
});
const { canUseCanvasExport, yieldToBrowser } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64')
);
function fixture() {
  const project = createProject('Export cuts');
  const item = addAsset(project, {
    id: 'video',
    name: 'Video',
    path: 'video.mp4',
    kind: 'video',
    ...project.canvas,
    duration: ticks(8),
    size: 1,
    hasAudio: true
  });
  return { project, item };
}

test('native-size cuts and gaps can use the canvas export path without changing the project', () => {
  const { project, item } = fixture();
  const right = splitItem(project, item.id, ticks(3));
  const snapshot = JSON.stringify(project);
  assert.equal(canUseCanvasExport(project), true);
  assert.equal(JSON.stringify(project), snapshot);
  right.placement.begin += ticks(1);
  assert.equal(canUseCanvasExport(project), true);
});

test('compositing, resampling and animation keep the general compositor', () => {
  const cases = [
    ({ project }) => {
      project.assets[0].width /= 2;
    },
    ({ item }) => {
      item.clip.visual.scaleX = 0.5;
    },
    ({ item }) => {
      item.clip.visual.positionX = 0.25;
    },
    ({ item }) => {
      item.clip.visual.rotationDegrees = 30;
    },
    ({ item }) => {
      item.clip.visual.opacity = 0.5;
    },
    ({ item }) => {
      item.clip.visual.crop.left = 0.1;
    },
    ({ item }) => {
      item.clip.visual.flipHorizontal = true;
    },
    ({ item }) => {
      item.clip.visual.blendMode = 'screen';
    },
    ({ item }) => {
      item.clip.effects = [{ enabled: true, templateId: 'blur' }];
    },
    ({ item }) => {
      item.clip.automation = { opacity: { keyframes: [] } };
    },
    ({ project }) => {
      project.timeline.transitions.push({});
    },
    ({ project, item }) => {
      project.timeline.tracks[0].items.push(structuredClone(item));
    },
    ({ project }) => {
      addText(project, { content: 'Overlay', length: ticks(1) });
    }
  ];
  for (const change of cases) {
    const f = fixture();
    change(f);
    assert.equal(canUseCanvasExport(f.project), false, change.toString());
  }
});

test('hidden and disabled visual layers do not disqualify a plain video export', () => {
  const { project } = fixture();
  const text = addText(project, { content: 'Hidden', length: ticks(1) });
  text.enabled = false;
  assert.equal(canUseCanvasExport(project), true);
  text.enabled = true;
  project.timeline.tracks.find((track) => track.items.includes(text)).visible = false;
  assert.equal(canUseCanvasExport(project), true);
});

test('yield uses the browser scheduler with a timer fallback', async (t) => {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'scheduler');
  t.after(() =>
    old ? Object.defineProperty(globalThis, 'scheduler', old) : delete globalThis.scheduler
  );
  let yielded = 0;
  const scheduler = {
    async yield() {
      assert.equal(this, scheduler);
      yielded++;
    }
  };
  Object.defineProperty(globalThis, 'scheduler', { configurable: true, value: scheduler });
  await yieldToBrowser();
  assert.equal(yielded, 1);
  Object.defineProperty(globalThis, 'scheduler', { configurable: true, value: undefined });
  await yieldToBrowser();
});
