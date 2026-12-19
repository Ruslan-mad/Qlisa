import { useEffect, useRef, type CSSProperties } from "react";
import type { ImageEffectParams } from "../../lib/types";
import { GLINT_SHAPES, MAX_IMAGE_EFFECTS, imageEffectColorComponents, imageEffectIndex, imageEffectRandomSeed, imageEffectTiming, isAnimatingImageEffect } from "./imageEffectModel";
import imageEffectSource from "./imageEffect.glsl?raw";

const vertexSource = `#version 300 es
out vec2 uv;

void main() {
  vec2 position = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  uv = vec2(position.x, 1.0 - position.y);
  gl_Position = vec4(position * 2.0 - 1.0, 0.0, 1.0);
}`;

const fragmentSource = `#version 300 es
precision highp float;
precision highp int;
in vec2 uv;
out vec4 color;
uniform sampler2D sourceImage;

${imageEffectSource}

void main() {
  color = imageFxSample(sourceImage, uv, false);
}`;

type Renderer = {
  upload: (image: HTMLImageElement) => boolean;
  setEffects: (effects: readonly ImageEffectParams[]) => void;
  draw: (elapsed: number) => void;
  dispose: () => void;
};

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
  gl.deleteShader(shader);
  return null;
}

function createRenderer(canvas: HTMLCanvasElement): Renderer | null {
  const gl = canvas.getContext("webgl2", {
    alpha: true,
    antialias: false,
    depth: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer: true,
    stencil: false,
  });
  if (!gl) return null;

  const vertex = compileShader(gl, gl.VERTEX_SHADER, vertexSource);
  const fragment = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
  const program = gl.createProgram();
  if (vertex && fragment && program) {
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
  }
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!program || !gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  const texture = gl.createTexture();
  if (!texture) {
    gl.deleteProgram(program);
    return null;
  }

  gl.useProgram(program);
  const count = gl.getUniformLocation(program, "uFxCount");
  const uniformLocations = Array.from({ length: 9 }, (_, index) => gl.getUniformLocation(program, `uFx${index}[0]`));
  const uniforms = uniformLocations.map(() => new Float32Array(MAX_IMAGE_EFFECTS * 4));
  gl.uniform1i(gl.getUniformLocation(program, "sourceImage"), 0);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  let aspect = 1;
  let slotsSource: readonly ImageEffectParams[] | null = null;
  let slots: readonly ImageEffectParams[] = [];
  let hasRandomLoop = false;
  return {
    upload(image) {
      try {
        // DOM image rows and effect UV both start at the top.
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
      } catch {
        return false;
      }
      if (gl.getError() !== gl.NO_ERROR) return false;
      aspect = image.naturalWidth / image.naturalHeight;
      const scale = Math.min(1, 720 / Math.max(image.naturalWidth, image.naturalHeight));
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      gl.viewport(0, 0, canvas.width, canvas.height);
      return true;
    },
    setEffects(effects) {
      if (effects === slotsSource) return;
      slotsSource = effects;
      slots = effects.filter(({ kind }) => kind !== "none").slice(0, MAX_IMAGE_EFFECTS);
      hasRandomLoop = false;
      gl.uniform1i(count, slots.length);
      slots.forEach((effect, index) => {
        const offset = index * 4;
        uniforms[0].set([imageEffectIndex(effect.kind), 0, effect.strength, aspect], offset);
        uniforms[1].set([effect.angle_deg, effect.direction_deg, effect.center_x, effect.center_y], offset);
        uniforms[2].set([effect.from_x, effect.from_y, effect.to_x, effect.to_y], offset);
        uniforms[3].set([effect.from_scale, effect.to_scale, Number(effect.smooth), Number(effect.repeat)], offset);
        uniforms[4].set([effect.c_x, effect.c_y, effect.d_x, effect.d_y], offset);
        const seed = imageEffectRandomSeed(effect);
        hasRandomLoop ||= seed !== 0 && effect.repeat;
        uniforms[5].set([effect.c_scale, effect.d_scale, seed, 0], offset);
        uniforms[6].set(imageEffectColorComponents(effect.color_from), offset);
        uniforms[7].set(imageEffectColorComponents(effect.color_to), offset);
        uniforms[8].set([GLINT_SHAPES[effect.glint_shape].index, effect.glint_size, effect.glint_blur, effect.glint_angle_deg], offset);
      });
      for (let index = 1; index < uniforms.length; index++) gl.uniform4fv(uniformLocations[index], uniforms[index]);
    },
    draw(elapsed) {
      for (let index = 0; index < slots.length; index++) {
        const offset = index * 4;
        const { phase, cycle } = imageEffectTiming(slots[index], elapsed, uniforms[5][offset + 2] !== 0);
        uniforms[0][offset + 1] = phase;
        uniforms[0][offset + 3] = aspect;
        uniforms[5][offset + 3] = cycle;
      }
      if (hasRandomLoop) gl.uniform4fv(uniformLocations[5], uniforms[5]);
      gl.uniform4fv(uniformLocations[0], uniforms[0]);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    dispose() {
      gl.deleteTexture(texture);
      gl.deleteProgram(program);
    },
  };
}

type PreviewSettings = {
  asset: string;
  effects: readonly ImageEffectParams[];
  playing: boolean;
  restart: number;
  placing: boolean;
};

export function ImageEffectPreview({
  asset, effects, playing, restart, placing, style, onAspect,
}: PreviewSettings & { style: CSSProperties; onAspect: (aspect: number) => void }) {
  const image = useRef<HTMLImageElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const settings = useRef<PreviewSettings>({ asset, effects, playing, restart, placing });
  const invalidate = useRef(() => {});

  useEffect(() => {
    const target = canvas.current;
    const source = image.current;
    if (!target || !source) return;

    let renderer: Renderer | null = null;
    let attempted = false;
    let intersecting = typeof IntersectionObserver === "undefined";
    let frame: number | null = null;
    let uploadedSource = "";
    let failedSource = "";
    let previousAsset = "";
    let previousRestart = -1;
    let lastDraw = -Infinity;
    let previousTime: number | null = null;
    let elapsed = 0;
    let needsDraw = true;
    let live = false;

    const showLive = (value: boolean) => {
      if (live === value) return;
      live = value;
      target.toggleAttribute("data-live", value);
      source.toggleAttribute("data-live", value);
    };
    const stop = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      previousTime = null;
    };
    const canDraw = () => intersecting && !document.hidden && !settings.current.placing
      && settings.current.effects.some(({ kind }) => kind !== "none");
    const schedule = () => {
      if (frame === null) frame = requestAnimationFrame(draw);
    };
    function draw(now: number) {
      frame = null;
      const current = settings.current;
      if (!canDraw() || !renderer || uploadedSource !== current.asset) return;
      if (current.playing && previousTime !== null) elapsed += now - previousTime;
      previousTime = current.playing ? now : null;
      const advancing = current.playing && current.effects.some((params) => isAnimatingImageEffect(params, elapsed));
      if (now - lastDraw < 1_000 / 30) {
        schedule();
        return;
      }
      if (current.playing || needsDraw) {
        renderer.draw(elapsed);
        lastDraw = now;
        needsDraw = false;
        showLive(true);
      }
      if (advancing) schedule();
    }
    const refresh = () => {
      const current = settings.current;
      if (previousAsset !== current.asset || previousRestart !== current.restart) {
        if (previousAsset !== current.asset) showLive(false);
        previousAsset = current.asset;
        previousRestart = current.restart;
        elapsed = 0;
        previousTime = null;
      }
      if (!current.playing) previousTime = null;
      needsDraw = true;
      if (!canDraw()) {
        stop();
        if (current.placing || !current.effects.some(({ kind }) => kind !== "none")) showLive(false);
        return;
      }
      if (!source.complete || !source.naturalWidth || failedSource === current.asset) return;
      if (!attempted) {
        attempted = true;
        renderer = createRenderer(target);
      }
      if (!renderer) return;
      if (uploadedSource !== current.asset) {
        if (!renderer.upload(source)) {
          failedSource = current.asset;
          return;
        }
        uploadedSource = current.asset;
      }
      renderer.setEffects(current.effects);
      schedule();
    };
    const loseContext = (event: Event) => {
      event.preventDefault();
      renderer = null;
      stop();
      showLive(false);
    };
    const restoreContext = () => {
      attempted = false;
      uploadedSource = "";
      failedSource = "";
      refresh();
    };
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(([entry]) => {
      intersecting = entry.isIntersecting;
      refresh();
    });
    observer?.observe(target);
    document.addEventListener("visibilitychange", refresh);
    target.addEventListener("webglcontextlost", loseContext);
    target.addEventListener("webglcontextrestored", restoreContext);
    invalidate.current = refresh;
    refresh();
    return () => {
      stop();
      observer?.disconnect();
      document.removeEventListener("visibilitychange", refresh);
      target.removeEventListener("webglcontextlost", loseContext);
      target.removeEventListener("webglcontextrestored", restoreContext);
      renderer?.dispose();
      showLive(false);
      invalidate.current = () => {};
    };
  }, []);

  useEffect(() => {
    settings.current = { asset, effects, playing, restart, placing };
    invalidate.current();
  }, [asset, effects, playing, restart, placing]);

  return <>
    <img
      ref={image}
      src={asset}
      className="image-effect-source"
      alt=""
      draggable={false}
      style={style}
      onLoad={(event) => {
        const { naturalWidth, naturalHeight } = event.currentTarget;
        if (naturalHeight) onAspect(naturalWidth / naturalHeight);
        invalidate.current();
      }}
    />
    <canvas ref={canvas} aria-hidden="true" className="image-effect-canvas" style={style} />
  </>;
}
