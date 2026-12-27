// The particle layer: one draw call of points that morph between two shapes on
// the GPU. JavaScript never touches a single point; every frame it only sends
// where each group sits, how far the morph is and a few effect strengths.
//
// Each point belongs to a group: 0..TEAM_MAX-1 are agents, CORE is the middle.
// The shapes at both ends of a morph can group their points differently.
import { TEAM_MAX } from "@/lib/story";
import { outlineOf } from "@/lib/stage/icons";

export const CORE = TEAM_MAX;
export const GROUPS = TEAM_MAX + 1;

const VERTEX = `
precision highp float;
attribute vec4 a,b,r; attribute float ga,gb;
uniform float T,t,asp,px,swirl,noiseA,noiseB,hold,ringA,ringB,even,flow,back,alpha;
uniform vec4 oa[${GROUPS}],ob[${GROUPS}],ca[${GROUPS}],cb[${GROUPS}],fp[${GROUPS}],ex[${GROUPS}],wave;
uniform vec3 mouse,hot; uniform vec2 look,wo;
varying vec4 c;
vec3 ry(vec3 p,float n){float s=sin(n),k=cos(n);return vec3(p.x*k+p.z*s,p.y,p.z*k-p.x*s);}
float nz(vec3 p){return sin(p.x*4.+T*1.4)*sin(p.y*3.6+T)*sin(p.z*4.4-T*1.2);}
void main(){
  int i=int(ga+.5), j=int(gb+.5);
  float shellA=step(ga,${CORE - 1}.5), shellB=step(gb,${CORE - 1}.5);
  float k=clamp(t*1.5-r.x*.5,0.,1.); k=k*k*k*(k*(k*6.-15.)+10.);
  vec3 la=ry(a.xyz*(1.+noiseA*nz(a.xyz)*shellA),ex[i].x), lb=ry(b.xyz*(1.+noiseB*nz(b.xyz)*shellB),ex[j].y);
  vec3 p=mix(la*oa[i].w+oa[i].xyz,lb*ob[j].w+ob[j].xyz,k);
  float z=mix(la.z,lb.z,k), arc=sin(k*3.14159);
  p+=arc*swirl*.32*vec3(sin(p.y*3.+r.y*6.3+T*.4),cos(p.x*2.6+r.z*6.3),1.4*sin(r.w*6.3));
  p+=.0013*sin(T*1.7+r.yzw*40.);
  // a share of an agent's points streams from the core while it works, or back into it
  float en=ex[j].z, s=smoothstep(r.w*8.,r.w*8.+.12,en)*step(r.w,.12)*flow*shellB;
  float f=fract(T*(.22+.16*r.y)+r.x); f=mix(f,1.-f,back);
  vec3 path=mix(fp[${CORE}].xyz,fp[j].xyz,f); path.y+=sin(f*3.14159)*(.16+.05*(r.z-.5)); path+=(r.yzw-.5)*.03;
  p=mix(p,path,s); z=mix(z,0.,s);
  // hold to allow: the ring fills clockwise
  vec2 q=mix(b.xy,a.xy,step(.5,ringA)); float ring=max(ringA*(1.-k),ringB*k);
  float on=step(fract(atan(q.x,q.y)/6.28318+1.),hold-.0001)*ring;
  p.xy+=on*normalize(q+.0001)*(.035+.05*r.y);
  // shockwave
  vec2 dv=p.xy-wo; float ds=length(dv)+.0001; float w=exp(-pow((ds-wave.x)*4.5,2.))*wave.y;
  p.xy+=dv/ds*w; p.z+=w*1.1;
  // the camera follows the pointer a little
  p=ry(p,look.x); float cy=cos(look.y),sy=sin(look.y); p=vec3(p.x,p.y*cy-p.z*sy,p.z*cy+p.y*sy);
  float sc=3./max(3.-p.z,.12); vec2 scr=p.xy*sc;
  // the pointer pushes points aside
  vec2 md=scr-mouse.xy; float ml=length(md)+.0001; float mf=exp(-ml*ml*16.)*mouse.z; scr+=md/ml*mf*.2;
  gl_Position=vec4(scr.x/asp,scr.y,0.,1.);
  gl_PointSize=max(1.,px*mix(sc,1.,even)*mix(.8+.4*r.y,1.,even)*(1.+on*.9+s*.5+w*1.5));
  vec4 one=vec4(mix(ca[i].rgb,hot,a.w),ca[i].a), two=vec4(mix(cb[j].rgb,hot,b.w),cb[j].a);
  c=mix(one,two,k); c.a*=alpha*mix(mix(.2,1.,smoothstep(-1.,-.05,z)),1.,even); c.a=mix(c.a,alpha,s*.9);
}`;
const FRAGMENT = `precision mediump float; varying vec4 c;
void main(){vec2 d=gl_PointCoord-.5; float a=c.a*smoothstep(.5,.36,length(d)); if(a<.01)discard; gl_FragColor=vec4(c.rgb*a,a);}`;

type Point = [x: number, y: number, z: number, hot?: number];

export interface Shape {
  points: WebGLBuffer;
  groups: WebGLBuffer;
}

export type ShapeSpec =
  | { kind: "scatter" | "globe" | "sphere" | "ring" | "dust" | "planets" }
  | { kind: "team"; ids: string[] }
  | { kind: "icon"; id: string }
  | { kind: "sheet"; aspect: number }
  | { kind: "bars"; bars: { height: number; hot: boolean }[]; aspect: number };

export type Uniforms = Record<string, number | Float32Array | number[]>;

/** Repeatable randomness, so shapes look the same on every visit. */
function randomizer(seed: number) {
  let state = seed;
  return () => (state = (state * 16807) % 2147483647) / 2147483647;
}

const GOLDEN = Math.PI * (3 - Math.sqrt(5));
function onSphere(i: number, n: number): Point {
  const y = 1 - (2 * (i + 0.5)) / n;
  const q = Math.sqrt(1 - y * y);
  return [Math.cos(i * GOLDEN) * q, y, Math.sin(i * GOLDEN) * q];
}

interface Mask {
  size: number;
  area: number;
  on: (u: number, v: number) => boolean;
}

function drawIcon(outline: string[]): Mask {
  const size = 264;
  const canvas = Object.assign(document.createElement("canvas"), { width: size, height: size });
  const pen = canvas.getContext("2d", { willReadFrequently: true })!;
  pen.translate(12, 12);
  pen.scale(10, 10);
  pen.lineWidth = 1.9;
  pen.lineCap = pen.lineJoin = "round";
  for (const part of outline) {
    const [kind, ...values] = part.split(" ");
    const n = values.map(Number);
    if (kind === "C") {
      pen.beginPath();
      pen.arc(n[0], n[1], values[3] ? 1.3 : n[2], 0, 7);
      if (values[3]) pen.fill();
      else pen.stroke();
    } else if (kind === "R") {
      pen.beginPath();
      pen.roundRect(n[0], n[1], n[2], n[3], n[4]);
      pen.stroke();
    } else pen.stroke(new Path2D(part));
  }
  const pixels = pen.getImageData(0, 0, size, size).data;
  let area = 0;
  for (let i = 3; i < pixels.length; i += 4) if (pixels[i] > 128) area++;
  return { size, area, on: (u, v) => pixels[(Math.round(v) * size + Math.round(u)) * 4 + 3] > 128 };
}

export type Particles = NonNullable<ReturnType<typeof createParticles>>;

/**
 * Null where WebGL is off, and `onFail` where its driver refuses the shader:
 * the words and colour fields still work without it.
 */
export function createParticles(canvas: HTMLCanvasElement, count: number, onFail: () => void) {
  const context = canvas.getContext("webgl", { alpha: true, premultipliedAlpha: true, antialias: false });
  if (!context) return null;
  const gl = context;
  const coreAt = Math.floor(count * 0.8);

  let locations: Record<string, { at: WebGLUniformLocation; type: number }> = {};
  let attributes: Record<string, number> = {};
  let shapes = new Map<string, Shape>();
  const masks = new Map<string, Mask>();
  let ready = false;
  /** The shader while the driver is still compiling it. */
  let program: WebGLProgram | null = null;
  const parallel = gl.getExtension("KHR_parallel_shader_compile");

  const buffer = (data: Float32Array) => {
    const made = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, made);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    return made;
  };

  /** Hands the shader to the driver, which compiles it beside the page's own work. */
  function begin() {
    program = gl.createProgram()!;
    for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
  }

  /** Asking for the result before it is there would make the page wait for it. */
  function finish(): boolean {
    const made = program;
    if (!made || (parallel && !gl.getProgramParameter(made, parallel.COMPLETION_STATUS_KHR))) return false;
    program = null;
    if (!gl.getProgramParameter(made, gl.LINK_STATUS)) {
      if (!gl.isContextLost()) onFail();
      return false;
    }
    gl.useProgram(made);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    locations = {};
    for (let i = 0; i < gl.getProgramParameter(made, gl.ACTIVE_UNIFORMS); i++) {
      const info = gl.getActiveUniform(made, i)!;
      locations[info.name.replace("[0]", "")] = { at: gl.getUniformLocation(made, info.name)!, type: info.type };
    }
    attributes = {};
    for (const name of ["a", "b", "r", "ga", "gb"]) {
      attributes[name] = gl.getAttribLocation(made, name);
      gl.enableVertexAttribArray(attributes[name]);
    }
    const random = randomizer(42);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer(new Float32Array(count * 4).map(() => random())));
    gl.vertexAttribPointer(attributes.r, 4, gl.FLOAT, false, 0, 0);
    shapes = new Map();
    return true;
  }

  const mask = (id: string) => {
    if (!masks.has(id)) masks.set(id, drawIcon(outlineOf(id)));
    return masks.get(id)!;
  };

  /** A hexagonal grid cut to the icon, so it reads like a printed halftone. */
  function lattice(id: string, n: number, random: () => number): Point[] {
    const icon = mask(id);
    const step = Math.sqrt((icon.area / n) * 1.1547) * 1.012;
    const points: Point[] = [];
    for (let row = 0, v = 1; v < icon.size - 1; row++, v += step * 0.866) {
      for (let u = 1 + ((row % 2) * step) / 2; u < icon.size - 1; u += step) {
        if (icon.on(u, v)) points.push([(u / icon.size) * 2 - 1, 1 - (v / icon.size) * 2, 0]);
      }
    }
    return shuffle(points, random);
  }

  function shuffle<Item>(items: Item[], random: () => number): Item[] {
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
    }
    return items;
  }

  function build(spec: ShapeSpec): Shape {
    const random = randomizer(7);
    const share = (groups: number) => Math.ceil(coreAt / groups);
    let groups = 1;
    let at: (i: number) => Point;

    switch (spec.kind) {
      case "scatter":
        at = () => [(random() - 0.5) * 4.4, (random() - 0.5) * 3, (random() - 0.5) * 2.4];
        break;
      case "globe": {
        // Wavy latitude lines wind around the lit core. Shuffle their order
        // so a transition to the agent teams draws from the entire globe.
        const rows = Math.round(Math.sqrt(count) * 0.55);
        const cols = Math.ceil(count / rows);
        const order = shuffle(Array.from({ length: count }, (_, i) => i), random);
        at = (i) => {
          const index = order[i];
          const angle = (index % cols) * 2 * Math.PI / cols;
          const lat = (Math.floor(index / cols) / rows - 0.5) * Math.PI;
          const bent = lat + 0.32 * Math.cos(lat) * Math.sin(2 * angle + 3.4 * lat);
          const radius = Math.cos(bent);
          return [radius * Math.cos(angle), Math.sin(bent), radius * Math.sin(angle)];
        };
        break;
      }
      case "sphere":
        // The last fifth orbits the sphere in three thin rings.
        at = (i) => {
          if (i < coreAt) return onSphere(i, coreAt);
          const ring = i % 3;
          const turn = random() * Math.PI * 2;
          const q = [1.3, 1.36, 1.62][ring] + (random() - 0.5) * 0.035;
          const [x, y, z] = [Math.cos(turn) * q, (random() - 0.5) * 0.02, Math.sin(turn) * q];
          const tilt = ring === 2 ? -0.62 : 0.42;
          return [x * Math.cos(tilt) - y * Math.sin(tilt), x * Math.sin(tilt) + y * Math.cos(tilt), z];
        };
        break;
      case "ring":
        at = () => {
          const turn = random() * Math.PI * 2;
          const q = 1 + (random() - 0.5) * 0.17 * Math.sqrt(random());
          return [Math.sin(turn) * q, Math.cos(turn) * q, (random() - 0.5) * 0.1];
        };
        break;
      case "dust":
        // What is left when a run stops: everything has dropped to the floor.
        at = () => {
          const x = (random() + random() - 1) * 0.95;
          return [x, -0.7 + 0.16 * random() * random() + 0.05 * Math.sin(x * 5), (random() - 0.5) * 0.7];
        };
        break;
      case "planets":
        groups = TEAM_MAX;
        at = (i) => (i < coreAt ? onSphere(i % share(TEAM_MAX), share(TEAM_MAX)) : [(random() - 0.5) * 4.4, (random() - 0.5) * 2, (random() - 0.5) * 1.6]);
        break;
      case "team": {
        groups = Math.max(1, spec.ids.length);
        const icons = spec.ids.map((id) => lattice(id, share(groups), random));
        at = (i) => {
          if (i >= coreAt || !icons.length) return onSphere(i % (count - coreAt), count - coreAt);
          const icon = icons[Math.floor(i / share(groups))];
          return icon[(i % share(groups)) % icon.length];
        };
        break;
      }
      case "icon": {
        const icon = lattice(spec.id, count, random);
        const order = shuffle(Array.from({ length: count }, (_, i) => i), random);
        at = (i) => icon[order[i] % icon.length];
        break;
      }
      case "sheet": {
        const across = Math.max(1, Math.floor(Math.sqrt(count * spec.aspect)));
        const down = Math.max(1, Math.floor(count / across));
        const order = shuffle(Array.from({ length: count }, (_, i) => i), random);
        at = (i) => {
          const k = order[i] % (across * down);
          return [(((k % across) + 0.5) / across - 0.5) * spec.aspect, 0.5 - (Math.floor(k / across) + 0.5) / down, 0];
        };
        break;
      }
      case "bars": {
        // Evenly spaced dots in every column, so more dots mean more time.
        const slot = spec.aspect / Math.max(1, spec.bars.length);
        const wide = slot * 0.72;
        const area = spec.bars.reduce((sum, bar) => sum + bar.height * wide, 0) || 1;
        const step = Math.max(0.004, Math.sqrt(area / count));
        const points: Point[] = spec.bars.flatMap((bar, n) => {
          const column: Point[] = [];
          for (let y = step / 2; y < Math.max(bar.height, step); y += step) {
            for (let x = step / 2; x < wide; x += step) {
              column.push([n * slot + x + (slot - wide) / 2 - spec.aspect / 2, y - 0.5, 0, bar.hot ? 1 : 0]);
            }
          }
          return column;
        });
        shuffle(points, random);
        at = (i) => points[i % Math.max(1, points.length)] ?? [0, -0.5, 0];
        break;
      }
    }

    const points = new Float32Array(count * 4);
    const group = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const [x, y, z, hot = 0] = at(i);
      points.set([x, y, z, hot], i * 4);
      group[i] = i >= coreAt ? CORE : Math.min(groups - 1, Math.floor(i / share(groups)));
    }
    return { points: buffer(points), groups: buffer(group) };
  }

  function shape(spec: ShapeSpec): Shape {
    const key = JSON.stringify(spec);
    const known = shapes.get(key);
    if (known) return known;
    // Results and logs make new shapes all the time; the oldest ones go.
    if (shapes.size > 40) {
      const [oldest, old] = shapes.entries().next().value!;
      gl.deleteBuffer(old.points);
      gl.deleteBuffer(old.groups);
      shapes.delete(oldest);
    }
    const made = build(spec);
    shapes.set(key, made);
    return made;
  }

  function attach(name: string, source: WebGLBuffer, size: number) {
    gl.bindBuffer(gl.ARRAY_BUFFER, source);
    gl.vertexAttribPointer(attributes[name], size, gl.FLOAT, false, 0, 0);
  }

  // A phone can take the GPU away at any time and give it back later.
  const onLost = (event: Event) => {
    event.preventDefault();
    ready = false;
    program = null;
  };
  canvas.addEventListener("webglcontextlost", onLost);
  canvas.addEventListener("webglcontextrestored", begin);
  begin();

  return {
    count,
    get ready() {
      ready ||= finish();
      return ready;
    },
    shape,
    resize(width: number, height: number, density: number) {
      canvas.width = Math.round(width * density);
      canvas.height = Math.round(height * density);
      gl.viewport(0, 0, canvas.width, canvas.height);
    },
    clear() {
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    },
    draw(from: Shape, to: Shape, uniforms: Uniforms) {
      attach("a", from.points, 4);
      attach("b", to.points, 4);
      attach("ga", from.groups, 1);
      attach("gb", to.groups, 1);
      for (const [name, value] of Object.entries(uniforms)) {
        const uniform = locations[name];
        if (!uniform) continue;
        if (typeof value === "number") gl.uniform1f(uniform.at, value);
        else if (uniform.type === gl.FLOAT_VEC2) gl.uniform2fv(uniform.at, value);
        else if (uniform.type === gl.FLOAT_VEC3) gl.uniform3fv(uniform.at, value);
        else gl.uniform4fv(uniform.at, value);
      }
      gl.drawArrays(gl.POINTS, 0, count);
    },
    dispose() {
      canvas.removeEventListener("webglcontextlost", onLost);
      canvas.removeEventListener("webglcontextrestored", begin);
    },
  };
}
