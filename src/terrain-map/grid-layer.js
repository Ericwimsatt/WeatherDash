import { MercatorCoordinate } from "maplibre-gl";
import terrain from "./regional-terrain.json";

const minZoom = 7;
const maxZoom = terrain.maxZoom;
const samplesPerSide = 49;
const cacheLimit = 48;
const southwest = MercatorCoordinate.fromLngLat([terrain.bounds[0], terrain.bounds[1]]);
const northeast = MercatorCoordinate.fromLngLat([terrain.bounds[2], terrain.bounds[3]]);
const tileKey = ({ x, y, z }) => `${z}/${x}/${y}`;
const intersectsTerrain = ({ x, y, z }) => {
  const size = 2 ** z;
  return x < northeast.x * size && x + 1 > southwest.x * size &&
    y < southwest.y * size && y + 1 > northeast.y * size;
};

const vertex = `#version 300 es
uniform mat4 u_matrix;
uniform vec3 u_subtile;
out highp vec2 uv;
void main() {
  vec2 corner = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
  uv = (u_subtile.xy + corner * u_subtile.z) * (48.0 / 49.0) + (0.5 / 49.0);
  gl_Position = u_matrix * vec4(corner * 8192.0, 0.0, 1.0);
}`;

const fragment = `#version 300 es
precision highp float;
uniform sampler2D u_relief;
uniform vec3 u_colors[6];
uniform float u_opacity;
in highp vec2 uv;
out vec4 result;
const float thresholds[6] = float[6](${terrain.thresholds.map(n => n.toFixed(1)).join(", ")});
void main() {
  float relief = texture(u_relief, uv).r * (255.0 * 12.0);
  float halfWidth = max(0.05, 0.5 * fwidth(relief));
  float alpha = u_opacity * smoothstep(thresholds[0] - halfWidth, thresholds[0] + halfWidth, relief);
  vec3 color = u_colors[0];
  for (int i = 1; i < 6; i++) {
    color = mix(color, u_colors[i], smoothstep(thresholds[i] - halfWidth, thresholds[i] + halfWidth, relief));
  }
  result = vec4(color * alpha, alpha);
}`;

function createProgram(gl) {
  const program = gl.createProgram();
  const shaders = [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]].map(([type, source]) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
    gl.attachShader(program, shader);
    return shader;
  });
  gl.linkProgram(program);
  for (const shader of shaders) gl.deleteShader(shader);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
  return program;
}

async function decodeSamples(data) {
  const bitmap = await createImageBitmap(new Blob([data], { type: "image/png" }), {
    colorSpaceConversion: "none",
  });
  try {
    if (bitmap.width !== samplesPerSide || bitmap.height !== samplesPerSide) throw new Error("Unexpected relief tile size");
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(bitmap, 0, 0);
    const { data: rgba } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    const samples = new Uint8Array(samplesPerSide ** 2);
    for (let i = 0; i < samples.length; i++) samples[i] = rgba[4 * i];
    return samples;
  } finally {
    bitmap.close();
  }
}

const colors = new Float32Array(terrain.land.slice(1).flatMap(hex =>
  hex.slice(1).match(/../g).map(channel => Number.parseInt(channel, 16) / 255)
));

export function gridLayer(archive, report) {
  const tiles = new Map();
  let map, program, vao, uniforms, lifecycle;
  let enabled = true;
  let lastStatus;
  const tileCoordinates = new Float32Array(16);

  function status(message) {
    if (message === lastStatus) return;
    lastStatus = message;
    report(message);
  }

  function request(tile) {
    const key = tileKey(tile);
    let entry = tiles.get(key);
    if (entry) {
      tiles.delete(key);
      tiles.set(key, entry);
      return entry;
    }
    entry = { loading: true };
    tiles.set(key, entry);
    const { signal } = lifecycle;
    archive.getZxy(tile.z, tile.x, tile.y, signal)
      .then(response => response && decodeSamples(response.data))
      .then(samples => { entry.samples = samples; })
      .catch(error => { if (!signal.aborted) entry.error = error; })
      .finally(() => {
        entry.loading = false;
        if (!signal.aborted) map.triggerRepaint();
      });
    return entry;
  }

  function texture(gl, entry) {
    if (entry.texture || !entry.samples) return entry.texture;
    entry.texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, entry.texture);
    const currentAlignment = gl.getParameter(gl.UNPACK_ALIGNMENT);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, samplesPerSide, samplesPerSide, 0, gl.RED, gl.UNSIGNED_BYTE, entry.samples);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, currentAlignment);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    entry.samples = undefined;
    return entry.texture;
  }

  function findParent(tile) {
    for (let z = tile.z - 1; z >= minZoom; z--) {
      const scale = 2 ** (tile.z - z);
      const x = Math.floor(tile.x / scale);
      const y = Math.floor(tile.y / scale);
      const parent = tiles.get(tileKey({ x, y, z }));
      if (parent?.texture || parent?.samples) {
        return [parent, (tile.x - x * scale) / scale, (tile.y - y * scale) / scale, 1 / scale];
      }
    }
  }

  return {
    id: "compressed-relief",
    type: "custom",
    renderingMode: "2d",
    setEnabled(value) {
      enabled = value;
      if (!value) status("");
      map.triggerRepaint();
    },
    onAdd(view, gl) {
      map = view;
      lifecycle = new AbortController();
      program = createProgram(gl);
      vao = gl.createVertexArray();
      uniforms = Object.fromEntries(["u_matrix", "u_subtile", "u_relief", "u_colors[0]", "u_opacity"].map(name =>
        [name, gl.getUniformLocation(program, name)]
      ));
    },
    onRemove(_view, gl) {
      lifecycle.abort();
      for (const tile of tiles.values()) gl.deleteTexture(tile.texture ?? null);
      tiles.clear();
      gl.deleteVertexArray(vao);
      gl.deleteProgram(program);
    },
    render(gl, projection) {
      if (!enabled) return;
      const zoom = map.getZoom();
      const opacity = Math.max(0, Math.min(1, (zoom - minZoom) / 2));
      if (!opacity) {
        status("Terrain appears above zoom 7.");
        return;
      }
      const visible = map.coveringTiles({ tileSize: 512, minzoom: minZoom, maxzoom: maxZoom })
        .filter(({ canonical }) => intersectsTerrain(canonical));
      if (!visible.length) {
        status("Outside the terrain coverage area.");
        return;
      }

      gl.useProgram(program);
      gl.bindVertexArray(vao);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform1i(uniforms.u_relief, 0);
      gl.uniform1f(uniforms.u_opacity, opacity);
      gl.uniform3fv(uniforms["u_colors[0]"], colors);
      let loading = false;
      let failed = false;
      const keep = new Set();

      for (const tile of visible) {
        const { canonical } = tile;
        const key = tileKey(canonical);
        keep.add(key);
        const entry = request(canonical);
        loading ||= entry.loading;
        failed ||= !!entry.error;
        const ownTexture = texture(gl, entry);
        const parent = !ownTexture && (entry.loading || entry.error) && findParent(canonical);
        const tileTexture = ownTexture || (parent && texture(gl, parent[0]));
        if (!tileTexture) continue;

        const matrix = projection.getProjectionData({ tileID: { wrap: tile.wrap, canonical } }).mainMatrix;
        tileCoordinates.set(matrix);
        gl.uniformMatrix4fv(uniforms.u_matrix, false, tileCoordinates);
        gl.uniform3f(uniforms.u_subtile, parent ? parent[1] : 0, parent ? parent[2] : 0, parent ? parent[3] : 1);
        gl.bindTexture(gl.TEXTURE_2D, tileTexture);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }

      if (tiles.size > cacheLimit) {
        for (const [key, entry] of tiles) {
          if (keep.has(key) || entry.loading) continue;
          gl.deleteTexture(entry.texture ?? null);
          tiles.delete(key);
          if (tiles.size <= cacheLimit) break;
        }
      }

      status(failed ? "Some compressed terrain tiles could not load." : loading ? "Loading compressed terrain…" : "");
    },
  };
}
