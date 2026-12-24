// Draws the book of light (js/home-mark.js moves it): real pages that bend, two
// covers and the light on the paper, with WebGL on one small canvas that is kept
// and handed from one new conversation to the next. The whole book is two calls to the
// graphics card, whatever its pages are doing.
//
// Units: a page is 1 wide and 2·H high, the fold is the line x = 0, z is up from
// the table. A sheet lies on the right at t = 0 and on the left at t = 1.

const H = 0.7625;
export const PX = 70; // CSS pixels to a page's width
export const VIEW = { w: 250, h: 214, x: 125, y: 122 }; // the canvas, and where the book's middle is on it
const TILT = -34; // degrees the book leans back
const SHEETS = 7; // on each side, under the open pages
const GAP = 0.013; // between two sheets
export const PATTERNS = 5; // different kinds of light, one to a spread

const MOST = 26; // sheets at once: the shadow, two covers, both blocks and the leaves
const VERTEX = `#version 300 es
in vec2 a;
uniform mat4 M;
uniform vec4 P[${3 * MOST}]; // three to a sheet
uniform int first;
flat out ivec3 what; // kind, front, back
flat out vec2 look; // dim, seam
out vec2 at;
out vec3 normal;
const float PI = 3.14159265;
void main() {
  int n = (first + gl_InstanceID) * 3;
  float t = P[n].x, right = P[n].y, left = P[n].z, curl = P[n].w, twist = P[n + 1].x, hump = P[n + 1].y, grow = P[n + 1].z;
  int kind = int(P[n + 1].w);
  what = ivec3(kind, int(P[n + 2].x), int(P[n + 2].y));
  look = P[n + 2].zw;
  if (kind == 2) { // the shadow on the table
    at = vec2(a.x * 2.0 - 1.0, a.y);
    normal = vec3(0, 0, 1);
    gl_Position = M * vec4(at.x * right + left, at.y * 1.02 - 0.05, -0.16, 1);
    return;
  }
  float s = a.x * grow, d = s / 20.0, phi = 0.0;
  vec2 q = vec2(0);
  for (int i = 0; i <= 20; i++) { // along the paper, out from the fold
    float x = min((float(i) + 0.5) * d, s);
    float rest = hump * (1.3 * exp(-x / 0.15) - 0.2);
    phi = mix(rest, PI - rest, clamp(t + (curl + twist * a.y) * x, 0.0, 1.0));
    if (i < 20) q += d * vec2(cos(phi), sin(phi));
  }
  const float round = 0.065;
  float in_ = max(0.0, s - (grow - round));
  float y = a.y * (H + (grow - 1.0) - round + sqrt(max(0.0, round * round - in_ * in_)));
  at = vec2(s, y);
  normal = vec3(-sin(phi), 0, cos(phi));
  gl_Position = M * vec4(q.x, y, mix(right, left, t) + q.y, 1);
}`.replace(/\bH\b/g, H.toFixed(4));

const FRAGMENT = `#version 300 es
precision highp float;
precision highp int;
in vec2 at;
in vec3 normal;
flat in ivec3 what;
flat in vec2 look;
uniform float power, spread, reach, aim, time;
uniform vec4 pulses;
uniform vec3 hand;
uniform mat4 M;
out vec4 colour;
const float H = ${H.toFixed(4)}, TAU = 6.2831853;
const vec3 L[6] = vec3[6](vec3(.910,.376,.298), vec3(.949,.639,.235), vec3(.965,.827,.357), vec3(.373,.749,.549), vec3(.298,.592,.902), vec3(.353,.373,.816));
float soft(float a, float b, float x) { return smoothstep(a, b, x); }
vec3 mixed(int i, int j, float f) { return sqrt(mix(L[i] * L[i], L[j] * L[j], f * f * (3.0 - 2.0 * f))); }
vec3 spectrum(float k) { float p = clamp(k, 0.0, 1.0) * 5.0; int i = min(int(p), 4); return mixed(i, i + 1, p - float(i)); }
vec3 wheel(float k) { float p = fract(k) * 6.0; int i = min(int(p), 5); return mixed(i, (i + 1) % 6, p - float(i)); }
float hash(float n) { return fract(sin(n * 91.17) * 4375.85); }

// The logo: white in the fold, every colour further out.
vec4 fan(vec2 p) {
  float u = p.y + H, r = length(vec2(p.x, u + .05)), wide = .86 * max(spread, .05);
  float k = ((atan(p.x, u + .05) - aim) / wide + 1.0) / 2.0 + .012 * sin(time * .9 + r * 5.0);
  float edge = .09 / max(spread, .35);
  vec3 c = mix(vec3(1), spectrum(k), soft(.06, .55, spread));
  c = mix(c, vec3(1, .97, .88), exp(-r * r / .026));
  return vec4(c, max(soft(-edge, edge, k) * soft(-edge, edge, 1.0 - k), .0) * soft(reach, reach - .35, r));
}
// Rings, from the middle of the spread outwards.
vec4 rings(vec2 p) {
  p.y += .125 * (1.0 - exp(-abs(p.x) / .11)) - .07; // round to the eye, though the paper dips into the fold
  float d = length(p - vec2(aim * .5, 0)), k = d * .95 - time * .12, crest = fract(k * 3.0);
  vec3 c = mix(wheel(k), vec3(1), .22 * soft(.45, .95, crest) * soft(1.0, .95, crest) + .85 * exp(-d * d / .006));
  return vec4(c * (.80 + .20 * crest), soft(1.12, .62, d));
}
// Northern lights.
vec4 aurora(vec2 p) {
  float x = p.x - aim * .3, foot = -.42 + .16 * sin(x * 3.0 + time * .7) + .08 * sin(x * 7.0 - time * 1.1), h = p.y - foot;
  float rays = .72 + .28 * sin(x * 24.0 + 2.0 * sin(time * .8 + x * 4.0));
  return vec4(mix(spectrum((x + 1.0) / 2.0), vec3(1), .35 * exp(-h * h / .004)), soft(-.05, .05, h) * min(1.0, 1.25 * exp(-max(h, .0) * .95) * rays));
}
// Lines of writing, one after the other, on both pages.
vec4 writing(vec2 p) {
  float s = abs(p.x), row = floor((H - .13 - p.y) / .15), y = fract((H - .13 - p.y) / .15);
  if (row < 0.0 || row > 8.0) return vec4(0);
  float line = row + (p.x > 0.0 ? 9.0 : 0.0), x = p.x > 0.0 ? s - .13 : .91 - s, len = .42 + .36 * hash(line + 3.0);
  float done = clamp(mod(time * 2.6, 34.0) - line, 0.0, 1.0) * len, f = fwidth(x) + .004;
  float gap = 1.0; // between the words
  for (int i = 1; i < 4; i++) { float g = len * (float(i) + .55 * hash(line * 3.0 + float(i)) - .3) / 4.0; gap *= soft(.012, .012 + f, abs(x - g)); }
  float ink = soft(-f, 0.0, x) * soft(done + f, done, x) * gap * soft(.14, .24, y) * soft(.72, .62, y);
  float pen = step(.001, done) * step(done, len * .995) * exp(-pow((x - done) / .035, 2.0)) * soft(.05, .2, y) * soft(.8, .65, y);
  return vec4(mix(spectrum((line + x) / 18.0), vec3(1), .8 * pen), max(ink, pen));
}
// White light comes in over the left page, bends in the fold and falls apart.
vec4 refraction(vec2 p) {
  float bend = .06 * sin(time * .6) + aim * .4;
  if (p.x < 0.0) { float d = abs(p.y - (-.04 - p.x * (.46 + bend))); return vec4(vec3(1, .98, .93), soft(.095, .05, d)); }
  float k = (.62 - bend - atan(p.y + .04, p.x + .10)) / 1.5;
  return vec4(mix(vec3(1), spectrum(k), soft(.0, .28, p.x)), soft(-.05, .06, k) * soft(-.05, .06, 1.0 - k));
}
vec4 pattern(int n, vec2 p) { return n < 0 ? vec4(0) : n == 0 ? fan(p) : n == 1 ? rings(p) : n == 2 ? aurora(p) : n == 3 ? writing(p) : refraction(p); }

void main() {
  int kind = what.x, front = what.y, back = what.z;
  float dim = look.x, seam = look.y;
  if (kind == 2) { float d = length(max(abs(at) - vec2(.45, .3), 0.0) / vec2(.55, .7)); colour = vec4(0, 0, 0, dim * .34 * pow(soft(1.0, 0.0, d), 1.6)); return; }
  bool up = gl_FrontFacing;
  vec3 n = normalize((M * vec4(up ? normal : -normal, 0)).xyw * vec3(1.6, 1.4, -4.0));
  float light = clamp(dot(n, normalize(vec3(-.35, .5, .9))), 0.0, 1.0), rim = min(1.0 - at.x, H - abs(at.y));
  vec3 c;
  if (kind == 1) { // the covers
    c = vec3(.235, .305, .53) * (.50 + .72 * light);
    if (up) {
      vec2 p = at - vec2(.54, 0);
      float f = fwidth(at.x) + .003, frame = abs(max(abs(p.x) - .38, abs(p.y) - .62));
      c = mix(c, c * 1.4, .6 * soft(.006 + f, .006, frame));
      c *= 1.0 - .38 * exp(-pow((at.x - .075) / .016, 2.0));
      vec2 q = vec2(p.x, p.y + .30); // a small fan of light, stamped in the middle
      float k = (atan(q.x, q.y) / .62 + 1.0) / 2.0, r = length(q);
      c = mix(c, spectrum(k), .92 * soft(-.03, .03, k) * soft(-.03, .03, 1.0 - k) * soft(.52, .50, r) * step(0.0, q.y));
    }
  } else {
    vec2 p = vec2(up ? at.x : -at.x, at.y);
    float fold = mix(.50, 1.0, soft(0.0, .17, at.x));
    c = vec3(.262, .315, .468) * (.52 + .66 * light) * fold;
    c += vec3(.20, .22, .26) * hand.z * exp(-dot(p - hand.xy, p - hand.xy) / .07);
    vec4 l = pattern(up ? front : back, p);
    vec3 lit = l.rgb * (.74 + .34 * light) * mix(fold, 1.0, .55);
    float r = length(vec2(p.x, p.y + H));
    lit = mix(lit, vec3(1, .985, .93), (up ? front : back) == 0 ? exp(-r * r / .012) : 0.0);
    c = mix(c, lit, l.a * power);
    // Every key that is pressed sends a ring of light up the pages.
    vec4 w = (vec4(r) - pulses * 2.3) / .13;
    vec4 on = step(vec4(0), pulses) * exp(-w * w) * exp(-pulses * 1.3);
    c = mix(c, mix(c, vec3(1, .98, .93), .20 + .26 * l.a), min(on.x + on.y + on.z + on.w, 1.0) * power);
    c *= dim < 1.0 ? 1.0 + .75 * soft(.05, .0, rim) : mix(.72, 1.0, soft(0.0, .014, rim)); // the paper's edge
    c = mix(c, vec3(1, .96, .84), seam * soft(.05, 0.0, rim));
    c *= dim;
  }
  colour = vec4(c, 1);
}`;

let gl = null;
let canvas = null;
let where = {}; // uniforms
let count = 0; // indices of a sheet
const sheets = new Float32Array(12 * MOST);

function build() {
  const g = canvas.getContext('webgl2', { antialias: true, alpha: true, premultipliedAlpha: true, powerPreference: 'low-power' });
  if (!g) return false;
  const program = g.createProgram();
  for (const [type, source] of [[g.VERTEX_SHADER, VERTEX], [g.FRAGMENT_SHADER, FRAGMENT]]) {
    const s = g.createShader(type);
    g.shaderSource(s, source); g.compileShader(s);
    if (!g.getShaderParameter(s, g.COMPILE_STATUS)) { console.warn('home-book:', g.getShaderInfoLog(s)); return false; }
    g.attachShader(program, s);
  }
  g.linkProgram(program);
  if (!g.getProgramParameter(program, g.LINK_STATUS)) { console.warn('home-book:', g.getProgramInfoLog(program)); return false; }
  g.useProgram(program);
  where = {};
  for (let i = 0; i < g.getProgramParameter(program, g.ACTIVE_UNIFORMS); i++) { const { name } = g.getActiveUniform(program, i); where[name] = g.getUniformLocation(program, name); }
  // A sheet: closer steps at the fold, where it bends, and at the round corners.
  const us = [...Array.from({ length: 20 }, (_, i) => (i / 20) ** 1.6 * 0.93), 0.93, 0.945, 0.96, 0.973, 0.984, 0.992, 0.997, 1];
  const rows = 8;
  const points = us.flatMap((u) => Array.from({ length: rows + 1 }, (_, j) => [u, (2 * j) / rows - 1]).flat());
  const index = [];
  for (let i = 0; i < us.length - 1; i++) for (let j = 0; j < rows; j++) { const p = i * (rows + 1) + j; const q = p + rows + 1; index.push(p, q, q + 1, p, q + 1, p + 1); }
  count = index.length;
  g.bindBuffer(g.ARRAY_BUFFER, g.createBuffer()); g.bufferData(g.ARRAY_BUFFER, new Float32Array(points), g.STATIC_DRAW);
  g.bindBuffer(g.ELEMENT_ARRAY_BUFFER, g.createBuffer()); g.bufferData(g.ELEMENT_ARRAY_BUFFER, new Uint16Array(index), g.STATIC_DRAW);
  const a = g.getAttribLocation(program, 'a');
  g.enableVertexAttribArray(a); g.vertexAttribPointer(a, 2, g.FLOAT, false, 0, 0);
  g.enable(g.DEPTH_TEST); g.clearColor(0, 0, 0, 0);
  g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
  gl = g;
  return true;
}

/** The canvas with the book, or null where there is no WebGL (the picture stands in). */
export function bookCanvas(redraw) {
  if (canvas) return gl ? canvas : null;
  canvas = document.createElement('canvas');
  canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); gl = null; });
  canvas.addEventListener('webglcontextrestored', () => { if (build()) redraw(); });
  return build() ? canvas : null;
}

/**
 * k: x, y, size; yaw, pitch, roll in degrees; open 0 … 1 (the covers), sheets: t of the left block's
 * seven; leaves: pages on their way, lowest first ({ t, curl, twist, spread }); spread: the one that
 * lies open when none is; power, spreadOf, reach, aim, seam: the light; pulses; hand; time.
 */
export function drawBook(k) {
  if (!gl) return;
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  const [w, h] = [Math.round(VIEW.w * dpr), Math.round(VIEW.h * dpr)];
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  gl.viewport(0, 0, w, h);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  if (k.size < 0.02) return;
  const far = new DOMMatrix(); far.m34 = -1 / 6.5;
  const M = new DOMMatrix([(2 * PX) / VIEW.w, 0, 0, 0, 0, (2 * PX) / VIEW.h, 0, 0, 0, 0, -0.2, 0, (2 * VIEW.x) / VIEW.w - 1, 1 - (2 * VIEW.y) / VIEW.h, 0, 1])
    .multiply(far).translate(k.x, k.y).rotateAxisAngle(0, 0, 1, k.roll).rotateAxisAngle(0, 1, 0, k.yaw).rotateAxisAngle(1, 0, 0, TILT + k.pitch)
    .scale(k.size, k.size, k.size).translate(-0.5 * (1 - k.open), 0, 0);
  const set = (name, ...v) => { if (where[name]) gl[`uniform${v.length}f`](where[name], ...v); };
  gl.uniformMatrix4fv(where.M, false, M.toFloat32Array());
  set('power', k.power); set('spread', k.spreadOf); set('reach', k.reach); set('aim', k.aim); set('time', k.time);
  set('pulses', ...k.pulses); set('hand', ...k.hand);
  let n = 0;
  const sheet = (kind, { t, right, left, curl = 0, twist = 0, hump = k.open, grow = 1, front = 0, back = 0, dim = 1, seam = 0 }) => {
    if (n < MOST) sheets.set([t, right, left, curl, twist, hump, grow, kind, front, back, dim, seam], 12 * n++);
  };
  const art = (n) => ((n % PATTERNS) + PATTERNS) % PATTERNS;
  const top = 2 * SHEETS * GAP;

  sheet(2, { t: 0, right: 0.68 + 0.5 * k.open, left: 0.5 * (1 - k.open), dim: k.shadow });
  sheet(1, { t: 0, right: -2.4 * GAP, left: 0, hump: 0.35 * k.open, grow: 1.055 });
  sheet(1, { t: k.open, right: top + GAP, left: -2.4 * GAP, hump: 0.35 * k.open, grow: 1.055 });
  const first = k.leaves[0]?.spread ?? k.spread;
  const last = k.leaves.length ? k.leaves.at(-1).spread + 1 : k.spread;
  const under = (i) => (i % 2 ? 0.72 : 0.96); // sheets below the open ones, told apart
  for (let i = 0; i < SHEETS; i++) {
    const open = i === SHEETS - 1;
    const grow = 1 + 0.004 * (SHEETS - 1 - i);
    const lit = (n) => (open || (k.open < 1 && i > 3) ? art(n) : -1); // light only where it can be seen
    sheet(0, { t: 0, right: i * GAP, left: 0, front: lit(last), dim: open ? 1 : under(i), seam: k.seam, grow });
    sheet(0, { t: k.sheets[i], right: (2 * SHEETS - 1 - i) * GAP, left: i * GAP, curl: -0.5 * Math.sin(Math.PI * k.sheets[i]) * 0.5, front: lit(first), back: lit(first), dim: open ? 1 : under(i), seam: k.seam, grow });
  }
  k.leaves.forEach((l, i) => {
    const n = k.leaves.length;
    sheet(0, { t: l.t, right: (SHEETS + (n - 1 - i) * 0.6) * GAP, left: (SHEETS + i * 0.6) * GAP, curl: l.curl, twist: l.twist, front: art(l.spread), back: art(l.spread + 1) });
  });

  gl.uniform4fv(where['P[0]'], sheets);
  gl.enable(gl.BLEND); gl.depthMask(false); // the shadow
  gl.uniform1i(where.first, 0); gl.drawElementsInstanced(gl.TRIANGLES, count, gl.UNSIGNED_SHORT, 0, 1);
  gl.disable(gl.BLEND); gl.depthMask(true);
  gl.uniform1i(where.first, 1); gl.drawElementsInstanced(gl.TRIANGLES, count, gl.UNSIGNED_SHORT, 0, n - 1);
}
