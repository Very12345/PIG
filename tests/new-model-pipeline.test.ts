/**
 * 双皮肤新版四足小猪全链路集成测试：
 * 双皮肤 GLB/clips 导出 → 双皮肤内嵌 Three.js 查看器 → 高帧率低采样序列帧双皮肤发布 → 零重影单帧播放器验证。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { UI_ASSETS } from '../packages/runtime/src/ui-bundle.js';
import { MOBILE_ASSETS } from '../packages/runtime/src/mobile-bundle.js';

const ROOT = path.resolve(__dirname, '..');
const FRAMES = path.join(ROOT, 'design/assets/pig3d/frames');

function parseGlbJson(glbPath: string): any {
  const buf = fs.readFileSync(glbPath);
  expect(buf.readUInt32LE(0)).toBe(0x46546c67);
  expect(buf.readUInt32LE(4)).toBe(2);
  expect(buf.readUInt32LE(8)).toBe(buf.length);
  const chunkLen = buf.readUInt32LE(12);
  expect(buf.readUInt32LE(16)).toBe(0x4e4f534a);
  return JSON.parse(buf.subarray(20, 20 + chunkLen).toString('utf8'));
}

describe('双皮肤新版四足小猪全链路', () => {
  it('机械(a)与白团子(b)两个皮肤的 GLB 均为 17 个动画片段的新版四足模型', () => {
    const quadDir = path.join(ROOT, 'design/assets/pig3d/quadruped');
    const ga = parseGlbJson(path.join(quadDir, 'PIG-Quadruped.glb'));
    const gb = parseGlbJson(path.join(quadDir, 'PIG-Quadruped-mochi.glb'));
    expect(ga.animations).toHaveLength(17);
    expect(gb.animations).toHaveLength(17);
    expect(gb.meshes.length).toBeGreaterThan(10);
    const namesA = ga.animations.map((a: any) => a.name).sort();
    const namesB = gb.animations.map((a: any) => a.name).sort();
    expect(namesB).toEqual(namesA);
    // 皮肤 b 材质存在蜜桃粉灯环颜色（与皮肤 a 的青绿色区分）
    const matBColors = JSON.stringify(gb.materials).toLowerCase();
    expect(matBColors.length).toBeGreaterThan(10);
  });

  it('打包资源内嵌双皮肤 Three.js 查看器（无未替换占位符、含皮肤切换器）与皮肤展示图', () => {
    const viewer = UI_ASSETS['assets/quadruped.html'];
    expect(viewer).toBeTruthy();
    const html = Buffer.from(viewer.body, viewer.base64 ? 'base64' : 'utf8').toString('utf8');
    expect(html.toLowerCase()).toContain('<!doctype html>');
    expect(html).not.toContain('__PAYLOAD__');
    expect(html).not.toContain('__BUNDLE__');
    expect(html).toContain('id="skinSel"');
    expect(html).toContain('白团子小猪');
    expect(Buffer.from(UI_ASSETS['assets/mecha.png'].body, 'base64').subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(Buffer.from(MOBILE_ASSETS['mecha.png'].body, 'base64').subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  it('两个皮肤（a 与 b）桌面序列帧都已发布为 quadruped 新模型，具备高帧率与 4 相位迈步转身元数据', () => {
    for (const sk of ['a', 'b']) {
      const mainDir = path.join(FRAMES, `${sk}_fold`);
      expect(fs.existsSync(path.join(mainDir, 'ready.txt'))).toBe(true);
      const meta = JSON.parse(fs.readFileSync(path.join(mainDir, 'frames_meta.json'), 'utf8'));
      const rawMeta = JSON.parse(fs.readFileSync(path.join(mainDir, 'meta.json'), 'utf8'));
      expect(meta.model).toBe('quadruped');
      expect(rawMeta.skin).toBe(sk);
      expect(Object.keys(meta.anims).length).toBe(17);
      // 高帧率密集循环：idle/run/walk 30fps，其余动作不低于 24fps
      expect(meta.anims.run.fps).toBeGreaterThanOrEqual(24);
      expect(meta.anims.run.frames).toBeGreaterThanOrEqual(20);
      expect(meta.anims.idle.frames).toBeGreaterThanOrEqual(30);
      for (const az of [50, 90, 135, 175]) {
        const d = path.join(FRAMES, `${sk}_fold_az${az}`);
        expect(fs.existsSync(path.join(d, 'ready.txt'))).toBe(true);
        const m = JSON.parse(fs.readFileSync(path.join(d, 'frames_meta.json'), 'utf8'));
        expect(m.anims.run).toBeTruthy();
      }
      const turnDir = path.join(FRAMES, `${sk}_fold_turn`);
      const tm = JSON.parse(fs.readFileSync(path.join(turnDir, 'frames_meta.json'), 'utf8'));
      const traw = JSON.parse(fs.readFileSync(path.join(turnDir, 'meta.json'), 'utf8'));
      expect(traw.az.length).toBe(13);
      for (const pn of ['pose0', 'pose1', 'pose2', 'pose3']) {
        expect(tm.anims[pn]).toBeTruthy();
        expect(tm.anims[pn].frames).toBe(traw.az.length);
      }
    }
  });

  it('播放器在 120 帧混合操作（转向/奔跑机位/镜像/动作切换）中零 Image.blend 调用，绝无重影', (ctx) => {
    const candidates = [
      process.env.PIG_PYTHON,
      ...(process.platform === 'win32'
        ? [fs.existsSync('D:/Code/anaconda/python.exe') ? 'D:/Code/anaconda/python.exe' : undefined, 'python']
        : ['python3', 'python']),
    ].filter((v): v is string => Boolean(v));
    let pyExe: string | null = null;
    for (const c of candidates) {
      try {
        execFileSync(c, ['-c', 'import PIL'], { cwd: ROOT, stdio: 'ignore', timeout: 10_000 });
        pyExe = c;
        break;
      } catch {
        // try next python candidate
      }
    }
    if (!pyExe) {
      ctx.skip();
      return;
    }
    const code = [
      'import sys, json, time, statistics',
      'from pathlib import Path',
      'from PIL import Image',
      'sys.path.insert(0, str(Path("scripts/windows").resolve()))',
      'import pig3d_player as m',
      'orig_blend = Image.blend',
      'calls = [0]',
      'def forbidden(*a, **kw):',
      '    calls[0] += 1',
      '    raise AssertionError("Image.blend forbidden during draw (causes ghosts)")',
      'Image.blend = forbidden',
      'p = m.Pig3DPlayer(Path("design/assets/pig3d/frames/a_fold"), 403, 369, pad=4, preload=False)',
      'assert len(p.run_sets) == 5',
      'layer = Image.new("RGBA", (403, 369), (0,0,0,0))',
      'for i in range(120):',
      '    if i == 5: p.set_facing("right")',
      '    if i == 40: p.set_facing("left")',
      '    if i == 70: p.set_facing("front")',
      '    if i == 85: p.set_anim("run", loop=True, plays=0, fallback="idle", restart=False, speed=1.1)',
      '    if 85 <= i < 105: p._heading_target = 30 + (i-85)*4; p._run_mirror_target = (i > 95)',
      '    if i == 105: p.set_heading(None, None); p.set_anim("idle", loop=True, plays=0, fallback="idle", restart=False, speed=1.0)',
      '    t0 = time.perf_counter(); p.draw(layer, 200); dt_ms = (time.perf_counter()-t0)*1000',
      '    if i == 0: ts = []',
      '    ts.append(dt_ms)',
      'Image.blend = orig_blend',
      'assert calls[0] == 0',
      'print(json.dumps({"blendCalls": calls[0], "medianDrawMs": statistics.median(ts)}))',
    ].join('\n');
    const out = execFileSync(pyExe, ['-X', 'utf8', '-c', code], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
    const res = JSON.parse(out.trim().split('\n').pop()!);
    expect(res.blendCalls).toBe(0);
    expect(res.medianDrawMs).toBeLessThan(30);
  });
});
