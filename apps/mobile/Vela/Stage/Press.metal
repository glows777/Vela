#include <metal_stdlib>
using namespace metal;

// Positions are in world space, with +Y up and +Z toward the lens.
// Match the layouts of PressPose and PressMesh.Vertex.
struct PressUniforms {
    float4x4 rig, body, plane;
    float4 viewport; // full aspect, vertical lens shift, model scale, lens distance
    float4 controls; // time, page, paper feed, velocity
    float4 paper;    // printed length, tear, key press, housing departure
    float4 postcard; // card center, card scale, bob, horizontal tilt
};

struct ModelVertex {
    float4 pos, normal;
    float2 uv;
};
enum Surface : uint {
    lacquer,
    base,
    seam,
    cream,
    rubber,
    key,
    silver,
    bronze,
    darkSteel,
    brushed,
    lamp,
    gap,
    sheet,
    fold0,
    fold1,
    fold2,
    fold3,
    fold4,
    fold5
};
enum Part : uint { housing, dial, pushKey, airplane, card, roll };

struct Point {
    float4 clip [[position]];
    float3 world, normal, local;
    float2 uv;
    float unroll;
    uint surface [[flat]];
    uint part [[flat]];
};

float2 rotate2(float2 p, float a) {
    float c = cos(a), s = sin(a);
    return float2(c * p.x - s * p.y, s * p.x + c * p.y);
}
float sq(float v) {
    return v * v;
}
float grain(float2 p) {
    float3 q = fract(p.xyx * float3(.1339, .103, .119));
    q += dot(q, q.yxz + 35.41);
    return fract((q.x + q.y) * q.z) - .5;
}

float4 projectPoint(float3 p, constant PressUniforms &f) {
    float w = f.viewport.w - p.z;
    float2 pos = p.xy * f.viewport.w;
    return float4(2 * pos.x, w + (2 * pos.y - 2 * w * f.viewport.y) / f.viewport.x, w - 1, w);
}

vertex Point modelVertex(uint i [[vertex_id]], constant PressUniforms &f [[buffer(0)]],
                         const device ModelVertex *vertices [[buffer(1)]]) {
    ModelVertex v = vertices[i];
    uint surface = uint(v.pos.w), part = uint(v.normal.w);
    float3 p = v.pos.xyz, n = v.normal.xyz;
    float2 uv = v.uv;
    float peel = 0;
    float t = f.controls.x, feed = f.controls.z, kick = f.controls.w, cut = f.paper.y;
    float3 a;
    if (part == card || part == roll) {
        float loose = smoothstep(.03, 1.22, uv.y);
        p.x += loose * (.016 * sin(3.8 * uv.y + t * 1.57) + .057 * kick + .025 * sin(feed * 3 + 1.21 * uv.y));
        p.y += loose * (.009 * cos(t * 1.9 + uv.y * 3) + .012 * kick);
        p.z += loose * (.054 * sin(uv.y * 4.15 + t * .97) + .045 * kick);
        a = (f.rig * float4(p, 1)).xyz;
        if (part == card) {
            // Both sections share the same edge until the cut begins.
            peel = smoothstep(0., .78, cut - (.103 * uv.x - .076 * uv.y) * smoothstep(0., .15, cut));
            float swing = sin(peel * M_PI_F);
            float2 flat = rotate2((uv - .5) * float2(.55, .423) * f.postcard.y, -.071 + .297 * swing);
            float3 target = float3(flat.x, f.viewport.y - f.postcard.x + flat.y, .147);
            a = mix(a, target, peel);
            a += float3(.021, -.117, .573 + .145 * sin(uv.y * 3.15)) * swing * f.viewport.z;
        } else {
            a.y += smoothstep(0., .63, cut) * 1.4;
            a.x -= cut * .32;
        }
    } else {
        if (part == dial) {
            float angle = 4.116 * feed;
            p.xz = rotate2(p.xz, angle);
            n.xz = rotate2(n.xz, angle);
            p += float3(.217, .142, .126);
        }
        if (part == pushKey)
            p.y -= .009 * (f.paper.z + .46 * abs(kick));
        float4x4 transform = part == airplane ? f.plane : f.body;
        a = (transform * float4(p, 1)).xyz;
        n = (transform * float4(n, 0)).xyz;
    }
    float4 pos = projectPoint(a, f);
    if ((part <= pushKey && f.paper.w >= .9999) || (part == roll && cut >= .68) || (part == airplane && cut > .54))
        pos = float4(2, 2, 2, 1);
    return {pos, a, n, p, uv, peel, surface, part};
}

struct Pixel {
    float4 pos [[position]];
    float2 uv;
};
vertex Pixel backdropVertex(uint id [[vertex_id]]) {
    float2 uv = float2((id << 1) & 2, id & 2);
    return {float4(uv * float2(2, -2) + float2(-1, 1), .999, 1), uv};
}

fragment half4 backdrop(Pixel in [[stage_in]], constant PressUniforms &f [[buffer(0)]]) {
    float2 p = in.uv;
    float lift = f.paper.y, pick = smoothstep(.08, .94, lift), completion = smoothstep(.06, .91, lift);
    float page = clamp(f.controls.y, 0., 2.);
    float3 bg = mix(float3(230, 247, 240), float3(224, 237, 244), min(page, 1.));
    bg = mix(mix(bg, float3(232, 248, 240), saturate(page - 1)), float3(247, 245, 236), completion) / 255.;
    float3 light = mix(float3(200, 238, 221), float3(176, 210, 229), min(page, 1.));
    light = mix(mix(light, float3(191, 236, 221), saturate(page - 1)), float3(231, 236, 220), completion) / 255.;
    float radius = length((p - float2(.49, .36)) / float2(.68, .44));
    float3 paperColor = mix(light, bg, smoothstep(0., .98, radius));
    paperColor = mix(paperColor, float3(1.), .11 * saturate((.62 - p.y) * 1.56));
    float center = mix(f.viewport.y + .61 * f.viewport.z, f.postcard.x + .251 * f.postcard.y, pick);
    float size = mix(f.viewport.z, f.postcard.y, pick);
    float2 d = float2(p.x - .5, p.y * f.viewport.x - center);
    float2 spread = mix(float2(.227, .035), float2(.213, .037), pick) * max(.01, size);
    float shadow = exp(-dot(d / spread, d / spread)) * (.439 - .26 * pick);
    shadow *= mix(1.0, smoothstep(0., .25, f.postcard.y), pick);
    paperColor = mix(paperColor, float3(.079, .21, .163), shadow);
    return half4(half3(paperColor + grain(in.pos.xy) * .021), 1);
}

constexpr sampler inkSampler(coord::normalized, address::clamp_to_edge, filter::linear, mip_filter::linear,
                             max_anisotropy(8));
float3 printedPaper(Point in, bool frontFacing, constant PressUniforms &f, array<texture2d<half>, 3> art) {
    float2 q = in.uv;
    float tooth = .008 * abs(fract(q.x * 51.) * 2. - 1.) + .0027 * (grain(floor(q * float2(320., 10.))) + .5);
    if (in.part == card && min(q.y, 1 - q.y) < tooth * smoothstep(0., .17, f.paper.y))
        discard_fragment();
    if (q.y > f.paper.x + tooth)
        discard_fragment();
    float feed = f.controls.z + 1 - q.y;
    float frame = floor(feed), v = 1 - fract(feed), side = min(q.x, 1 - q.x);
    float2 uv = (float2(q.x, v) - float2(.039, .089)) / float2(.922, .859);
    float fade = 1 - .385 * smoothstep(.93, 1.74, q.y);
    if (frame < 0) {
        uv = uv * float2(.517, .193) + float2(.424, .819);
        fade *= .72;
    }
    // WebP textures are loaded with top-left origin. Paper coordinates
    // start at the cutter and increase towards the top edge.
    uv.y = 1 - uv.y;
    uint index = frame < 0 ? 2 : uint(min(frame, 2.));
    float3 photo = float3(art[index].sample(inkSampler, clamp(uv, .001, .999)).rgb);
    float margin = min(side - .039, min(v - .089, .948 - v));
    float pitch = length(fract(rotate2(q * float2(.53, .412) * 308, .522)) - .5);
    float dotInk = smoothstep(.137, .49, pitch);
    float3 n = normalize(cross(dfdy(in.world), dfdx(in.world)));
    if (n.z < 0)
        n = -n;
    float front = frontFacing ? 1.0 : .185;
    float3 ivory = float3(.998, .974, .922);
    float3 pigment = mix(ivory, photo * float3(1.01, .992, .966), .974 * fade * front);
    float3 c = mix(ivory, pigment + .031 * (dotInk - .422), smoothstep(-.001, .001, margin));
    c += mix(.033, .019, smoothstep(-.003, .003, margin)) * grain(floor(float2(q.x, -feed) * 1555.));
    if (frame >= 0 && v < .085) {
        float2 ic = float2((q.x - .827) * .85, v - .043);
        for (int j = 0; j < 3; j++) {
            float pin = 1 - smoothstep(.0063, .0091, length(ic - float2(.035 * j, 0)));
            c = mix(c, abs(float(j) - frame) < .3 ? float3(.895, .308, .144) : float3(.632, .662, .611), pin);
        }
        float dash = (1 - smoothstep(.003, .005, abs(v - .043))) * step(.043, q.x) * (1 - step(.125, q.x));
        c = mix(c, float3(.19, .317, .306), dash);
    }
    float diffuse = saturate(dot(n, normalize(float3(-.4, .52, .806))));
    float contact = mix(.64 + .36 * smoothstep(0., .12, q.y), 1., in.unroll);
    float curl = 1 - .27 * exp(-sq((q.y - 1.245) * 5.8));
    float shade = (.809 + .218 * diffuse) * clamp(1 + .55 * min(in.world.z, 0.), .619, 1.) * curl;
    shade *= 1 - .245 * smoothstep(.98, 1.15, q.y) * smoothstep(0., .26, -in.world.z);
    c *= shade * contact;
    c += exp(-sq((q.y - .916) * 24.)) * .035 + float3(.019, .015, .009) * pow(saturate(n.z), 5.);
    return c + float3(.118, .093, .072) * (1 - smoothstep(.0, .012, side));
}

float3 hardware(Point i, constant PressUniforms &f) {
    float3 n = normalize(i.normal), v = normalize(float3(0, 0, f.viewport.w) - i.world);
    float3 r = reflect(-v, n);
    float3 sun = normalize(float3(-3.21, 4.9, 2.41));
    float3 rim = normalize(float3(1.57, 2.55, -3.4));
    float spec = pow(saturate(dot(n, normalize(sun + v))), 72.);
    float sheen = pow(1 - saturate(dot(n, v)), 4.);
    float diffuse = .612 + .501 * saturate(dot(n, sun)) + .161 * saturate(dot(n, rim)) + .058 * n.y;
    float strip = exp(-sq((r.x + .658) * 15.0)) * smoothstep(.22, .66, r.y);
    float fill = exp(-sq((r.z + .317) * 9.)) * smoothstep(.25, .76, r.x);
    float edge = pow(saturate(dot(r, rim)), 48.);
    float texture = grain(floor(i.local.xz * 4100.) + i.local.y * 3191.);
    float3 warm = float3(1., .938, .862), c;
    uint m = i.surface;
    if (m == brushed) {
        float2 p = i.uv;
        float angle = atan2(p.y, p.x) - 4.116 * f.controls.z;
        float d = length(p);
        float shine = cos(f.controls.x * .78) * .21 + f.postcard.w * .89 + f.controls.w * 1.1;
        float l = .701 + .129 * cos(2 * angle + shine) + .083 * cos(4 * angle + 1. + shine) +
                  .049 * sin(7 * angle) + .03 * cos(d * 218.);
        l *= .97 + .035 * cos(8 * d);
        l += .095 * smoothstep(.64, .91, d);
        float line =
            (1 - smoothstep(.005, .031, abs(p.x))) * smoothstep(.62, .7, p.y) * (1 - smoothstep(.88, .916, p.y));
        return mix(float3(l * 1.055, l * 1.02, l), float3(.21, .181, .143), line);
    } else if (m == lamp) {
        return f.paper.z > .1 || abs(f.controls.w) > .02 ? float3(.98, .99, .86) : float3(1, .69, .27);
    } else if (m >= fold0) {
        const float3 folds[6] = {float3(1, .28, .061),   float3(.91, .19, .04),   float3(.53, .098, .032),
                                 float3(.99, .26, .094), float3(.93, .211, .064), float3(1, .31, .102)};
        return folds[m - fold0] * (.686 + .543 * abs(dot(n, sun))) + .031 * texture;
    } else if (m == cream) {
        float2 p = i.local.xz;
        float a = 1 - .28 * exp(-52 * abs(length(p - float2(.217, .126)) - .076));
        float b = 1 - .56 * exp(-51 * abs(p.y + .018)) * (1 - smoothstep(.25, .342, abs(p.x)));
        float d = 1 - .43 * exp(-33. * length((p - float2(-.231, .137)) * float2(.74, 1.)));
        float cast = 1 - .055 * exp(-sq((p.y - .028) * 11.)) * (1 - smoothstep(.235, .35, abs(p.x)));
        c = float3(.975, .914, .837) * min(diffuse, 1.012) * a * b * d * cast + .046 * texture;
        c += .15 * spec + sheen * .071;
    } else if (m == silver || m == bronze || m == darkSteel) {
        float l = .34 + .46 * abs(r.y) + .12 * cos(6 * r.x) + .064 * sin(13 * r.x) + .591 * strip + .62 * fill;
        if (m == bronze)
            l *= .68;
        if (m == darkSteel)
            l *= .63;
        c = l * warm + sheen * .19 + texture * .034;
    } else if (m == rubber || m == gap) {
        c = float3(.066, .072, .062) * diffuse + .025 * texture;
    } else {
        c = m == base ? float3(.88, .188, .049) : float3(.976, .261, .094);
        if (m == key)
            c = float3(.047, .354, .344);
        if (m == seam)
            c = float3(.45, .116, .04);
        c *= diffuse + .083 * (1 - saturate(n.y));
        c += warm * (.657 * spec + .44 * strip + .342 * fill + .576 * edge + .115 * sheen);
        c += .035 * pow(saturate(dot(n, normalize(v + sun))), 9.) + .019 * texture;
    }
    return c;
}

fragment half4 modelColor(Point i [[stage_in]], bool front [[front_facing]],
                          constant PressUniforms &f [[buffer(0)]], array<texture2d<half>, 3> art [[texture(0)]]) {
    float3 color;
    if (i.surface == sheet) {
        color = printedPaper(i, front, f, art);
    } else {
        color = hardware(i, f);
    }
    float y = (f.viewport.y - i.world.y * f.viewport.w / (f.viewport.w - i.world.z)) / f.viewport.x;
    float alpha = smoothstep(.01, .11, y);
    return half4(half3(color), half(alpha));
}
