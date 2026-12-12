export const SPIN = 0.045
const SHEAR = 0.3
const TILT = 0.6

const VERTEX = `
attribute vec2 a_pos;
attribute float a_lit;
uniform float u_angle;
uniform vec2 u_scale;
uniform float u_now;
uniform float u_size;
varying float v_glow;
varying float v_lit;
varying float v_r;
void main() {
  float r = length(a_pos);
  float a = atan(a_pos.y, a_pos.x) + u_angle * (1.0 + ${SHEAR.toFixed(2)} * (1.0 - r));
  vec2 p = vec2(cos(a), sin(a) * ${TILT.toFixed(2)}) * r;
  gl_Position = vec4(p * u_scale, 0.0, 1.0);
  float age = a_lit < 0.0 ? -1.0 : u_now - a_lit;
  v_lit = age < 0.0 ? 0.0 : 1.0;
  v_glow = age < 0.0 ? 0.0 : max(0.0, 1.0 - age / 0.7);
  v_r = r;
  gl_PointSize = u_size * (1.0 + v_lit * 0.9 + v_glow * 2.5);
}`

const FRAGMENT = `
precision mediump float;
varying float v_glow;
varying float v_lit;
varying float v_r;
void main() {
  vec2 d = gl_PointCoord - 0.5;
  float fall = smoothstep(0.5, 0.0, length(d));
  vec3 base = mix(vec3(1.0, 0.92, 0.8), vec3(0.55, 0.5, 0.95), clamp(v_r * 1.3, 0.0, 1.0));
  vec3 lit = mix(vec3(1.0, 0.45, 0.78), vec3(1.0), v_glow);
  vec3 colour = mix(base * 0.55, lit, v_lit);
  float alpha = fall * mix(0.55, 0.95, v_lit);
  gl_FragColor = vec4(colour * alpha, alpha);
}`

function compiled(gl, type, source) {
  const shader = gl.createShader(type)
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? 'shader')
  return shader
}

export function screenOf(x, y, angle, width, height) {
  const r = Math.hypot(x, y)
  const a = Math.atan2(y, x) + angle * (1 + SHEAR * (1 - r))
  const s = scaleOf(width, height)
  return [width / 2 + Math.cos(a) * r * s, height / 2 - Math.sin(a) * TILT * r * s]
}

function scaleOf(width, height) {
  return Math.min(width / 2.1, height / (2.1 * TILT))
}

export function sky(canvas, stars) {
  const gl = canvas.getContext('webgl', { antialias: false, premultipliedAlpha: true })
  if (!gl) throw new Error('This browser has no WebGL')
  const program = gl.createProgram()
  gl.attachShader(program, compiled(gl, gl.VERTEX_SHADER, VERTEX))
  gl.attachShader(program, compiled(gl, gl.FRAGMENT_SHADER, FRAGMENT))
  gl.linkProgram(program)
  gl.useProgram(program)
  const count = stars.length / 2
  const position = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, position)
  gl.bufferData(gl.ARRAY_BUFFER, stars, gl.STATIC_DRAW)
  const aPos = gl.getAttribLocation(program, 'a_pos')
  gl.enableVertexAttribArray(aPos)
  gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0)
  const lit = new Float32Array(count).fill(-1)
  const litBuffer = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, litBuffer)
  gl.bufferData(gl.ARRAY_BUFFER, lit, gl.DYNAMIC_DRAW)
  const aLit = gl.getAttribLocation(program, 'a_lit')
  gl.enableVertexAttribArray(aLit)
  gl.vertexAttribPointer(aLit, 1, gl.FLOAT, false, 0, 0)
  const u = name => gl.getUniformLocation(program, name)
  const uniforms = { angle: u('u_angle'), scale: u('u_scale'), now: u('u_now'), size: u('u_size') }
  gl.enable(gl.BLEND)
  gl.blendFunc(gl.ONE, gl.ONE)
  const radius = new Float32Array(count)
  for (let at = 0; at < count; at++) radius[at] = Math.hypot(stars[2 * at], stars[2 * at + 1])
  let low = count
  let high = -1
  return {
    count,
    dispose() {
      gl.deleteBuffer(position)
      gl.deleteBuffer(litBuffer)
      gl.deleteProgram(program)
    },
    clear() {
      lit.fill(-1)
      low = 0
      high = count - 1
    },
    light(index, at) {
      lit[index] = at
      low = Math.min(low, index)
      high = Math.max(high, index)
    },
    // Spin keeps a star's radius, and untilting stretches screen distances by at most 1/TILT, so only
    // radii within that stretch of the untilted click can lie within reach.
    nearest(px, py, angle, width, height, within) {
      const s = scaleOf(width, height)
      const r0 = Math.hypot((px - width / 2) / s, (py - height / 2) / (TILT * s))
      const inner = r0 - within / (TILT * s)
      const outer = r0 + within / (TILT * s)
      let best
      let bestD = within * within
      for (let at = 0; at < count; at++) {
        const r = radius[at]
        if (r < inner || r > outer) continue
        const [x, y] = screenOf(stars[2 * at], stars[2 * at + 1], angle, width, height)
        const dd = (x - px) ** 2 + (y - py) ** 2
        if (dd < bestD) {
          bestD = dd
          best = at
        }
      }
      return best
    },
    draw(angle, now) {
      const ratio = window.devicePixelRatio || 1
      const width = canvas.clientWidth
      const height = canvas.clientHeight
      if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
        canvas.width = Math.round(width * ratio)
        canvas.height = Math.round(height * ratio)
      }
      gl.viewport(0, 0, canvas.width, canvas.height)
      gl.clearColor(0.008, 0.004, 0.02, 1)
      gl.clear(gl.COLOR_BUFFER_BIT)
      if (low <= high) {
        gl.bindBuffer(gl.ARRAY_BUFFER, litBuffer)
        gl.bufferSubData(gl.ARRAY_BUFFER, low * 4, lit.subarray(low, high + 1))
        low = count
        high = -1
      }
      const s = scaleOf(width, height)
      gl.uniform1f(uniforms.angle, angle)
      gl.uniform2f(uniforms.scale, (2 * s) / width, (2 * s) / height)
      gl.uniform1f(uniforms.now, now)
      gl.uniform1f(uniforms.size, Math.max(1, Math.min(2.6, 2.6 - Math.log10(count / 3e4))) * ratio)
      gl.drawArrays(gl.POINTS, 0, count)
    },
  }
}
