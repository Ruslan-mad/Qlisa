uniform vec4 uFx0[3]; // kind, phase, strength, source aspect
uniform vec4 uFx1[3]; // angle, direction, center x, center y
uniform vec4 uFx2[3]; // from x, from y, to x, to y
uniform vec4 uFx3[3]; // from scale, to scale, smooth, repeat

uniform vec4 uFx4[3]; // point C x/y, point D x/y
uniform vec4 uFx5[3]; // C/D scales, exact 24-bit seed (0 disables), 24-bit cycle
uniform vec4 uFx6[3]; // start RGB
uniform vec4 uFx7[3]; // end RGB
uniform vec4 uFx8[3]; // glint shape, radius, softness, rotation relative to path
uniform int uFxCount;

const float FX_PI = 3.14159265359;
const float FX_TURN = 2.0 * FX_PI;
const uint FX_RANDOM_MASK = 0xffffffu;

float imageFxEase(float phase) {
    return phase * phase * (3.0 - 2.0 * phase);
}

float imageFxProgress(int layer, float phase) {
    return uFx3[layer].z > 0.5 ? imageFxEase(phase) : phase;
}

vec2 imageFxTurn(vec2 p, float angle) {
    float c = cos(angle), s = sin(angle);
    return vec2(c * p.x - s * p.y, s * p.x + c * p.y);
}

vec2 imageFxZoom(vec2 uv, vec2 focus, float zoom) {
    return (uv - focus) / zoom + focus;
}

vec2 imageFxDirection(float degrees) {
    float angle = degrees * FX_PI / 180.0;
    return vec2(cos(angle), sin(angle));
}

uint imageFxHash(uint value) {
    value = (value ^ (value >> 16u)) * 0x7feb352du;
    value = (value ^ (value >> 15u)) * 0x846ca68bu;
    return value ^ (value >> 16u);
}

uint imageFxRandomKey(int layer, uint cycle, uint stream) {
    return imageFxHash(uint(uFx5[layer].z) ^ ((cycle & FX_RANDOM_MASK) * 0x9e3779b9u) ^ (stream * 0x85ebca6bu));
}

float imageFxUnit(uint key) {
    return float(key >> 8u) * (1.0 / 16777216.0);
}

vec2 imageFxRandomPoint(int layer, uint cycle, uint stream) {
    uint key = imageFxRandomKey(layer, cycle, stream);
    return vec2(float(key & 0xffffu), float(key >> 16u)) * (1.0 / 65536.0);
}

vec2 imageFxRandomPath(int layer, float phase, uint stream) {
    uint cycle = uint(uFx5[layer].w);
    return mix(imageFxRandomPoint(layer, cycle, stream), imageFxRandomPoint(layer, cycle + 1u, stream), imageFxEase(phase));
}

vec2 imageFxRandomCenter(int layer, vec2 center, float phase) {
    return mix(center, imageFxRandomPath(layer, phase, 1u), 0.30);
}

vec2 imageFxWander(int layer, vec2 center, float phase) {
    float position = phase * 4.0;
    uint key = uint(uFx5[layer].w) * 4u + uint(position);
    float t = fract(position);
    float a = 0.5 * (1.0 - t) * (1.0 - t);
    float c = 0.5 * t * t;
    // Three consecutive points of a quadratic B-spline. The adjacent segments
    // share both position and velocity, including the boundary between cycles.
    vec2 path = a * imageFxRandomPoint(layer, key, 7u)
        + (1.0 - a - c) * imageFxRandomPoint(layer, key + 1u, 7u)
        + c * imageFxRandomPoint(layer, key + 2u, 7u);
    return mix(center, path, 0.70);
}

float imageFxRandomAngle(int layer, uint cycle) {
    return FX_TURN * imageFxUnit(imageFxRandomKey(layer, cycle, 2u));
}

float imageFxRandomHeading(int layer, float phase) {
    uint cycle = uint(uFx5[layer].w);
    float a = imageFxRandomAngle(layer, cycle);
    float b = imageFxRandomAngle(layer, cycle + 1u);
    // Interpolate across the shorter arc so headings crossing zero do not jump.
    return a + (mod(b - a + FX_PI, FX_TURN) - FX_PI) * imageFxEase(phase);
}

vec2 imageFxFrame(vec2 uv, vec2 focus, float scale) {
    vec2 margin = vec2(0.5 / scale);
    return (uv - 0.5) / scale + clamp(focus, margin, 1.0 - margin);
}

vec2 imageFxMirror(vec2 uv) {
    return 1.0 - abs(mod(uv, 2.0) - 1.0);
}

float imageFxFilmTime(float phase) {
    // At the end of one play, hold the last grain and gate position.
    return min(floor(phase * 96.0), 95.0);
}

vec2 imageFxUV(int layer, int kind, vec2 uv) {
    if (kind == 0 || (kind >= 19 && kind != 26 && kind != 29 && kind != 30)) return uv;
    float phase = uFx0[layer].y;
    float amount = uFx0[layer].z;
    float zoom = 1.0 + amount;
    bool repeat = uFx3[layer].w > 0.5;
    vec2 aspect = vec2(max(uFx0[layer].w, 0.001), 1.0);
    vec2 center = uFx1[layer].zw;
    bool randomMotion = uFx5[layer].z > 0.0;
    if (randomMotion && (kind <= 3 || (kind >= 10 && kind <= 18 && kind != 14 && kind != 17) || kind == 30)) {
        center = imageFxRandomCenter(layer, center, phase);
    }
    vec2 p = (uv - center) * aspect;
    float t = 2.0 * FX_PI * phase;
    float progress = repeat ? 1.0 - abs(2.0 * phase - 1.0) : phase;
    progress = imageFxProgress(layer, progress);
    float breath = 0.5 - 0.5 * cos(t);
    float angle = uFx1[layer].x * FX_PI / 180.0;
    float travel = 0.5 - 0.5 / zoom;

    if (kind == 1) return imageFxZoom(uv, center, mix(1.0, zoom, progress));
    if (kind == 2) return imageFxZoom(uv, center, mix(zoom, 1.0, progress));
    if (kind == 3) return imageFxZoom(uv, center, mix(1.0, zoom, breath));
    if (kind == 4) {
        vec2 direction = imageFxDirection(uFx1[layer].y);
        float distance = mix(travel, -travel, progress);
        if (randomMotion) {
            float heading = imageFxRandomAngle(layer, uint(uFx5[layer].w));
            direction = vec2(cos(heading), sin(heading));
            // Return to the neutral frame at rest before using the next direction.
            if (repeat) {
                float seam = smoothstep(0.0, 0.12, phase) * smoothstep(0.0, 0.12, 1.0 - phase);
                distance = travel * sin(FX_TURN * imageFxProgress(layer, phase)) * seam;
            }
        }
        vec2 shift = direction * distance;
        return imageFxZoom(uv, vec2(0.5), zoom) + shift;
    }
    if (kind == 5) {
        vec2 shift = vec2(cos(t), sin(t) * 0.65) * travel;
        if (randomMotion) shift = imageFxTurn(shift, imageFxRandomHeading(layer, phase));
        return imageFxZoom(uv, vec2(0.5), zoom) - shift;
    }
    if (kind == 6) {
        return imageFxFrame(uv, mix(uFx2[layer].xy, uFx2[layer].zw, progress),
                            mix(uFx3[layer].x, uFx3[layer].y, progress));
    }
    if (kind == 7) {
        float heading = randomMotion ? imageFxRandomHeading(layer, phase) : 0.0;
        vec2 point = randomMotion ? imageFxTurn(uv - 0.5, heading) + 0.5 : uv;
        vec2 wave = vec2(sin(point.y * 8.0 + t), cos(point.x * 6.0 - t));
        if (randomMotion) wave = imageFxTurn(wave, -heading);
        return imageFxZoom(uv, vec2(0.5), zoom) + 0.45 * travel * wave;
    }
    if (kind == 8) {
        float turn = -angle * sin(t);
        if (randomMotion) turn *= 0.35 + 0.65 * imageFxRandomPath(layer, phase, 3u).x;
        float safeZoom = abs(cos(turn)) + abs(sin(turn)) * max(aspect.x, 1.0 / aspect.x);
        return 0.5 + imageFxTurn((uv - 0.5) * aspect, turn) / (aspect * max(zoom, safeZoom));
    }
    if (kind == 9) {
        vec2 shift = vec2(0.58 * sin(t) + 0.16 * sin(3.0 * t + 0.7),
                          0.47 * cos(t + 0.5) + 0.18 * sin(2.0 * t + 1.9));
        float heading = randomMotion ? imageFxRandomHeading(layer, phase) : radians(uFx1[layer].y);
        return imageFxZoom(uv, vec2(0.5), zoom) - imageFxTurn(shift, heading) * travel;
    }
    if (kind == 10) {
        float direction = cos(radians(uFx1[layer].y)) < 0.0 ? -1.0 : 1.0;
        if (randomMotion) {
            direction = (imageFxRandomKey(layer, uint(uFx5[layer].w), 4u) & 1u) == 0u ? -1.0 : 1.0;
            t = FX_TURN * imageFxEase(phase);
        }
        return center + imageFxTurn(p, -direction * t) / aspect;
    }
    if (kind == 11) {
        return center + imageFxTurn(p, -angle * sin(t)) / (aspect * mix(1.0, zoom, breath));
    }
    if (kind == 12) {
        float pulse = pow(breath, 4.0);
        return imageFxZoom(uv, center, mix(1.0, zoom, pulse));
    }
    if (kind == 13) {
        float radius = length(p);
        vec2 normal = p / max(radius, 0.0001);
        return imageFxZoom(uv, vec2(0.5), zoom)
            + normal * sin(radius * 28.0 - t) * (travel * 0.8 / max(aspect, vec2(1.0)));
    }
    if (kind == 14) {
        vec2 axis = vec2(1.0, 0.0);
        float position = uv.x;
        if (randomMotion) {
            float heading = imageFxRandomHeading(layer, phase);
            axis = vec2(cos(heading), sin(heading));
            position = 0.5 + dot(uv - 0.5, axis) / (abs(axis.x) + abs(axis.y));
        }
        float waving = sin(position * 10.0 - t) * position;
        return imageFxZoom(uv, vec2(0.5), zoom) + vec2(-axis.y, axis.x) * (waving * travel);
    }
    if (kind == 15) {
        float stretchAmount = amount * (repeat ? sin(t) : 0.55 + 0.45 * sin(t));
        vec2 stretch = vec2(1.0 + 0.25 * stretchAmount, 1.0 - 0.25 * stretchAmount);
        return center + (uv - center) / (stretch * zoom);
    }
    if (kind == 16) {
        float falloff = 1.0 - smoothstep(0.0, 0.65, length(p));
        float turn = repeat ? sin(t) : 0.25 + 0.75 * breath;
        return center + imageFxTurn(p, 4.0 * amount * falloff * turn) / aspect;
    }
    if (kind == 17) {
        vec2 movingCenter = randomMotion ? imageFxWander(layer, center, phase)
                                         : center + vec2(cos(t) * 0.2, sin(t) * 0.12);
        vec2 lens = uv - movingCenter;
        float weight = 1.0 - smoothstep(0.0, 0.3, length(lens * aspect));
        return uv - lens * weight * (amount * 0.7);
    }
    if (kind == 18) {
        float sector = FX_PI / 3.0;
        float azimuth = atan(p.y, p.x + 0.000001) + t;
        float folded = abs(mod(azimuth, sector) - sector * 0.5);
        vec2 foldedUv = center + vec2(cos(folded), sin(folded)) * length(p) / aspect;
        return imageFxMirror(mix(uv, foldedUv, amount));
    }
    if (kind == 26) {
        float path = 3.0 * (repeat ? 1.0 - abs(2.0 * phase - 1.0) : phase);
        int leg = min(int(path), 2);
        float legProgress = imageFxProgress(layer, path - float(leg));
        vec2 a = leg == 0 ? uFx2[layer].xy : (leg == 1 ? uFx2[layer].zw : uFx4[layer].xy);
        vec2 b = leg == 0 ? uFx2[layer].zw : (leg == 1 ? uFx4[layer].xy : uFx4[layer].zw);
        float aScale = leg == 0 ? uFx3[layer].x : (leg == 1 ? uFx3[layer].y : uFx5[layer].x);
        float bScale = leg == 0 ? uFx3[layer].y : (leg == 1 ? uFx5[layer].x : uFx5[layer].y);
        return imageFxFrame(uv, mix(a, b, legProgress), mix(aScale, bScale, legProgress));
    }
    if (kind == 29) {
        float frame = imageFxFilmTime(phase);
        vec2 jitter = vec2(sin(frame * 2.8), cos(frame * 1.9)) * (0.008 * amount);
        if (randomMotion) {
            float progress = phase * 8.0;
            uint key = uint(uFx5[layer].w) * 8u + uint(progress);
            vec2 a = imageFxRandomPoint(layer, key, 5u);
            vec2 b = imageFxRandomPoint(layer, key + 1u, 5u);
            jitter = (mix(a, b, imageFxEase(fract(progress))) - 0.5) * (0.019 * amount);
        }
        return imageFxZoom(uv, vec2(0.5), 1.0 + 0.03 * amount) + jitter;
    }
    if (kind == 30) {
        float radius = length(p);
        // Advancing by one reflected period closes the loop without resetting
        // the apparent zoom. Smooth the distant folds at the vanishing point.
        float folded = 1.0 - abs(mod(log2(max(radius, 0.001)) - 2.0 * phase, 2.0) - 1.0);
        float mapped = (0.14 + 0.64 * folded) * smoothstep(0.0, 0.035, radius);
        vec2 tunnel = center + p * (mapped / max(radius, 0.001)) / aspect;
        return imageFxMirror(mix(uv, tunnel, amount));
    }
    return uv;
}

float imageFxStarDistance(vec2 point, float radius) {
    float halfSector = FX_PI / 5.0;
    float angle = atan(point.y, point.x + 0.000001) + 0.5 * FX_PI;
    float folded = abs(mod(angle + halfSector, 2.0 * halfSector) - halfSector);
    float inner = 0.45;
    float boundary = radius * inner * sin(halfSector)
        / (inner * sin(halfSector - folded) + sin(folded));
    return length(point) - boundary;
}

float imageFxGlint(int layer, vec2 uv, float phase, bool repeat) {
    int shape = int(uFx8[layer].x);
    float radius = uFx8[layer].y;
    float turn = radians(uFx8[layer].w);
    vec2 aspect = vec2(max(uFx0[layer].w, 0.001), 1.0);
    float heading = radians(uFx1[layer].y);
    vec2 direction = imageFxDirection(uFx1[layer].y);
    vec2 offset = vec2(0.0);
    if (uFx5[layer].z > 0.0) {
        uint cycle = uint(uFx5[layer].w);
        heading = imageFxRandomAngle(layer, cycle);
        direction = vec2(cos(heading), sin(heading));
        float lateral = (imageFxUnit(imageFxRandomKey(layer, cycle, 6u)) - 0.5) * 0.36 * min(aspect.x, 1.0);
        offset = vec2(-direction.y, direction.x) * lateral;
    }
    vec2 halfBounds = 0.5 * aspect;
    float halfLine = 0.54 * length(aspect);

    // Hide the entire shape beyond the projected image on a repeating pass.
    // A one-shot pass stays near both edges so the authored effect is visible.
    vec2 reach = (halfBounds - abs(offset)) / max(abs(direction), vec2(0.00001));
    float edge = min(reach.x, reach.y);
    float projection = dot(abs(direction), halfBounds) + radius;
    float extent = repeat ? projection + (shape == 0 ? halfLine * abs(sin(turn)) : 0.0)
                          : 0.86 * edge;
    float sweep = mix(-extent, extent, imageFxProgress(layer, phase));
    vec2 point = (uv - 0.5) * aspect - direction * sweep - offset;
    if (shape != 2) point = imageFxTurn(point, -heading - turn);

    float distance;
    float feather = radius;
    if (shape == 0) {
        distance = length(vec2(point.x, max(abs(point.y) - halfLine, 0.0))) - radius;
    } else if (shape == 1) {
        distance = length(point / vec2(0.55, 1.0)) * 0.55 - 0.55 * radius;
        feather *= 0.55;
    } else if (shape == 2) {
        distance = length(point) - radius;
    } else {
        distance = imageFxStarDistance(point, radius);
        feather *= 0.34;
    }
    return 1.0 - smoothstep(-max(0.001, feather * uFx8[layer].z), 0.0, distance);
}

vec4 imageFxColor(int layer, int kind, vec4 rgba, vec2 uv) {
    if (kind < 19 || kind == 26 || kind == 30) return rgba;
    float phase = uFx0[layer].y;
    bool repeat = uFx3[layer].w > 0.5;
    float t = phase * 2.0 * FX_PI;
    float amount = uFx0[layer].z;
    float wave = 0.5 - 0.5 * cos(t);
    vec3 rgb = rgba.rgb;
    if (kind == 19) {
        rgb *= 1.0 + amount * (wave * 2.0 - 1.0);
    } else if (kind == 20) {
        rgb = mix(rgb, uFx6[layer].rgb, amount * imageFxGlint(layer, uv, phase, repeat));
    } else if (kind == 21) {
        vec3 axis = vec3(0.577350269);
        float angle = FX_PI * amount * (repeat ? sin(t) : imageFxProgress(layer, phase));
        rgb = rgb * cos(angle) + cross(axis, rgb) * sin(angle)
            + axis * dot(axis, rgb) * (1.0 - cos(angle));
    } else if (kind == 22) {
        vec2 direction = imageFxDirection(uFx1[layer].y);
        if (uFx5[layer].z > 0.0) {
            float heading = imageFxRandomHeading(layer, phase);
            direction = vec2(cos(heading), sin(heading));
        }
        float position = dot(uv, direction);
        vec3 tint = 0.5 + 0.5 * cos(vec3(0.0, 2.0943951, 4.1887902) + 7.0 * position - t);
        rgb = mix(rgb, tint, amount * 0.6);
    } else if (kind == 23) {
        vec2 center = uFx1[layer].zw;
        if (uFx5[layer].z > 0.0) center = imageFxRandomCenter(layer, center, phase);
        float radius = length((uv - center) * vec2(uFx0[layer].w, 1.0));
        rgb *= 1.0 - smoothstep(0.18, 0.68, radius) * amount * (repeat ? 0.25 + 0.75 * wave : 1.0);
    } else if (kind == 24) {
        vec2 center = uFx1[layer].zw;
        vec2 point = uFx5[layer].z > 0.0 ? imageFxWander(layer, center, phase)
                                         : center + vec2(cos(t), sin(t)) * vec2(0.25, 0.2);
        float radius = length((uv - point) * vec2(uFx0[layer].w, 1.0));
        float beam = 1.0 - smoothstep(0.04, 0.5, radius);
        rgb = rgb * (1.0 - amount * 0.6) + amount * beam * (vec3(1.0) - rgb * 0.4);
    } else if (kind == 25) {
        float flicker = 0.5 + 0.25 * sin(7.0 * t) + 0.15 * sin(13.0 * t) + 0.1 * cos(19.0 * t);
        rgb *= 1.0 - amount * flicker;
    } else if (kind == 27) {
        vec2 center = uFx1[layer].zw;
        float heading = radians(uFx1[layer].y);
        if (uFx5[layer].z > 0.0) {
            center = imageFxRandomCenter(layer, center, phase);
            heading = imageFxRandomHeading(layer, phase);
        }
        vec2 p = (uv - center) * vec2(uFx0[layer].w, 1.0);
        float azimuth = atan(p.y, p.x + 0.000001) - heading;
        float beam = pow(0.5 + 0.5 * cos(13.0 * azimuth - t), 4.0);
        float flare = (0.28 + 0.72 * beam) * (1.0 - smoothstep(0.03, 0.88, length(p)));
        rgb += (1.0 - rgb) * vec3(1.0, 0.79, 0.43) * (amount * flare);
    } else if (kind == 28) {
        float travel = repeat ? 1.0 - abs(2.0 * phase - 1.0) : phase;
        float blend = imageFxProgress(layer, travel);
        vec3 tint = mix(uFx6[layer].rgb, uFx7[layer].rgb, blend);
        float luma = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
        rgb = mix(rgb, tint * (0.25 + 0.75 * luma), amount);
    } else if (kind == 29) {
        float frame = imageFxFilmTime(phase);
        uvec2 cell = uvec2(uv * vec2(720.0 * uFx0[layer].w, 720.0));
        uint cellKey = cell.x ^ (cell.y * 0x9e3779b9u);
        float grain = imageFxUnit(imageFxHash(cellKey ^ (uint(frame) * 0x85ebca6bu)));
        float exposure = 0.90 + 0.10 * sin(frame * 2.4);
        if (uFx5[layer].z > 0.0) {
            // Crossfade grain and loop the exposure without a flash at the cut.
            float tick = repeat ? phase * 96.0 : min(phase * 96.0, 95.0);
            uint first = uint(tick) % 96u;
            uint second = (first + 1u) % 96u;
            float a = imageFxUnit(imageFxHash(cellKey ^ (first * 0x85ebca6bu)));
            float b = imageFxUnit(imageFxHash(cellKey ^ (second * 0x85ebca6bu)));
            grain = mix(a, b, fract(tick));
            exposure = 0.90 + 0.10 * sin(tick * (FX_TURN * 37.0 / 96.0));
        }
        float luma = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
        vec3 film = vec3(luma) * vec3(1.08, 1.0, 0.85);
        rgb = mix(rgb, film * exposure + (grain - 0.5) * 0.20, amount);
    }
    return vec4(clamp(rgb, 0.0, 1.0), rgba.a);
}

bool imageFxInside(vec2 uv) {
    return all(greaterThanEqual(uv, vec2(0.0))) && all(lessThanEqual(uv, vec2(1.0)));
}

vec4 imageFxRead(sampler2D source, vec2 uv, bool flipY) {
    return texture(source, vec2(uv.x, flipY ? 1.0 - uv.y : uv.y));
}

vec3 imageFxHighlights(vec4 premultiplied) {
    if (premultiplied.a <= 0.0) return vec3(0.0);
    float peak = max(premultiplied.r, max(premultiplied.g, premultiplied.b)) / premultiplied.a;
    return premultiplied.rgb * smoothstep(0.55, 1.0, peak);
}

vec4 imageFxGradeBefore(int layer, vec4 rgba, vec2 localUV[3]) {
    for (int previous = 0; previous < layer; ++previous) {
        int kind = int(uFx0[previous].x);
        if (kind < 31) rgba = imageFxColor(previous, kind, rgba, localUV[previous]);
    }
    return rgba;
}

const vec2 FX_TAPS[12] = vec2[12](
    vec2(0.23, 0.30), vec2(-0.30, 0.23), vec2(-0.23, -0.30), vec2(0.30, -0.23),
    vec2(0.89, 0.17), vec2(0.51, 0.72), vec2(-0.17, 0.89), vec2(-0.72, 0.51),
    vec2(-0.89, -0.17), vec2(-0.51, -0.72), vec2(0.17, -0.89), vec2(0.72, -0.51)
);

vec4 imageFxNeighborhood(sampler2D source, bool flipY, int layer, int kind,
                         vec2 uv, vec4 localImage, vec4 rgba, vec2 localUV[3]) {
    float amount = uFx0[layer].z;
    float phase = uFx0[layer].y;
    bool repeat = uFx3[layer].w > 0.5;
    float breath = 0.5 - 0.5 * cos(2.0 * FX_PI * phase);
    float intensity = kind == 31 ? (repeat ? 0.40 + 0.60 * breath : 1.0)
                                : 0.20 + 0.80 * (repeat ? breath : phase);
    float strength = amount * intensity;
    float radius = (kind == 31 ? 5.0 : 3.5) * mix(0.45, 1.0, strength) / 1080.0;
    vec2 minimum = 0.75 / vec2(textureSize(source, 0));
    vec2 footprint = max(minimum, radius / vec2(max(uFx0[layer].w, 0.001), 1.0));
    vec4 sum = vec4(0.0);
    for (int tap = 0; tap < 12; ++tap) {
        vec4 pixel = imageFxRead(source, uv + FX_TAPS[tap] * footprint, flipY);
        float weight = tap < 4 ? 2.0 : 1.0;
        sum += weight * (kind == 31 ? vec4(imageFxHighlights(pixel), 0.0) : pixel);
    }
    if (kind == 31) {
        vec3 highlights = sum.rgb * (strength / 16.0);
        vec4 lit = vec4(min(vec3(1.0), localImage.rgb + highlights), rgba.a);
        vec3 base = imageFxGradeBefore(layer, localImage, localUV).rgb;
        rgba.rgb += imageFxGradeBefore(layer, lit, localUV).rgb - base;
    } else {
        // RGB-only softening keeps the original matte. Filtering premultiplied
        // samples and normalizing by their alpha prevents dark fringes.
        sum += vec4(localImage.rgb * localImage.a, localImage.a) * 4.0;
        vec4 soft = vec4(sum.rgb / max(sum.a, 0.000001), rgba.a);
        vec3 base = imageFxGradeBefore(layer, localImage, localUV).rgb;
        rgba.rgb += (imageFxGradeBefore(layer, soft, localUV).rgb - base) * strength;
    }
    return vec4(clamp(rgba.rgb, 0.0, 1.0), rgba.a);
}

// Compose inverse motion in reverse order so a stack still reads the main
// image once. Apply light and color in stack order at each effect's own UV.
vec4 imageFxSample(sampler2D source, vec2 uv, bool flipY) {
    vec2 localUV[3];
    for (int layer = uFxCount - 1; layer >= 0; --layer) {
        localUV[layer] = uv;
        uv = imageFxUV(layer, int(uFx0[layer].x), uv);
        if (!imageFxInside(uv)) return vec4(0.0);
    }
    vec4 premultiplied = imageFxRead(source, uv, flipY);
    if (premultiplied.a <= 0.0) return vec4(0.0);
    vec4 localImage = vec4(premultiplied.rgb / premultiplied.a, premultiplied.a);
    vec4 rgba = localImage;
    for (int layer = 0; layer < uFxCount; ++layer) {
        int kind = int(uFx0[layer].x);
        if (kind >= 31) {
            if (uFx0[layer].z > 0.0) rgba = imageFxNeighborhood(source, flipY, layer, kind, uv, localImage, rgba, localUV);
        } else {
            rgba = imageFxColor(layer, kind, rgba, localUV[layer]);
        }
    }
    return rgba;
}
