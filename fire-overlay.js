// Fire response overlay for Google Maps. Transparent, and idle until you call it.
export function remainingRouteFromPosition(path, travelled, position, distanceBetween) {
  var remaining = Math.max(0, travelled);
  for (var i = 1; i < path.length; i++) {
    var segmentLength = distanceBetween(path[i - 1], path[i]);
    if (segmentLength > 0 && remaining <= segmentLength) {
      return [position].concat(path.slice(i));
    }
    remaining -= segmentLength;
  }
  return [position];
}

export function createFireOverlay(map, options) {
  "use strict";
  var opt = Object.assign({
    size: 1,
    speed: 12,
    stopMeters: 50,
    sprayMeters: 80,
    onState: null,
    onPosition: null,
    onRoute: null,
    host: null,
    project: null,
    externalFrameLoop: false
  }, options || {});
  var host = opt.host || map.getDiv();
  var cv = document.createElement("canvas");
  cv.style.cssText = "position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:5";
  host.appendChild(cv);
  var ctx = cv.getContext("2d");
  var view = null;
  if (typeof opt.project !== "function") {
    view = new google.maps.OverlayView();
    view.onAdd = function () {}; view.draw = function () {}; view.onRemove = function () {};
    view.setMap(map);
  }
  var W = 0, H = 0, OX = 0, OY = 0;
  var TAU = Math.PI * 2;
  function clamp(v, a, b) { a = a === undefined ? 0 : a; b = b === undefined ? 1 : b; return Math.min(b, Math.max(a, v)); }
  function lerp(a, b, u) { return a + (b - a) * u; }
  function smooth(u) { u = clamp(u); return u * u * (3 - 2 * u); }
  function rng(seed) {
    return function () {
      seed |= 0; seed = seed + 0x6D2B79F5 | 0;
      var t = Math.imul(seed ^ seed >>> 15, 1 | seed);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  function hex2rgb(h) { var n = parseInt(h.slice(1), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; }
  function shade(h, f) { var c = hex2rgb(h); return "rgb(" + (c[0] * f | 0) + "," + (c[1] * f | 0) + "," + (c[2] * f | 0) + ")"; }
  var MONO = '"JetBrains Mono", ui-monospace, Menlo, monospace';
  var UI = 'Inter, system-ui, -apple-system, "Segoe UI", sans-serif';


  var PITCH = 0.96, cosP = Math.cos(PITCH), sinP = Math.sin(PITCH), FOC = 1e9;

  var cam = { x: 0, y: 0, zoom: 1 };
  var cC = 1, sC = 0;
  function P(x, y, z) {
    var dx = x - cam.x, dy = y - cam.y;
    var xr = dx * cC - dy * sC, yr = dx * sC + dy * cC;
    var Y = yr * cosP - z * sinP, D = -yr * sinP - z * cosP;
    var k = FOC / (FOC + D);
    return [OX + xr * k * cam.zoom, OY + Y * k * cam.zoom, k, D];
  }
  function poly(pts, fill, stroke, lw) {
    ctx.beginPath();
    for (var i = 0; i < pts.length; i++) {
      var q = P(pts[i][0], pts[i][1], pts[i][2] || 0);
      if (i) ctx.lineTo(q[0], q[1]); else ctx.moveTo(q[0], q[1]);
    }
    ctx.closePath();
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw || 1; ctx.stroke(); }
  }
  function quad_(x, y, w, d, fill) { poly([[x, y], [x + w, y], [x + w, y + d], [x, y + d]], fill); }

  var F = { x: 0, y: 0 };
  var t = 0, T_DROP = 1.6, T_APPEAR, T_PUMP, T_HIT, T_OUT, T_BOUNCE, T_SWAP, T_SPRAYEND, T_SIREN_END;
  var fireGeo = null, path = [], truckGeo = null, heading = 90, travelled = 0, routeComplete = false;
  var mode = "idle", pumping = false, fire = 100, dep = 0, raf = 0, last = 0, lastKey = "";
  var fireP = [], smokeP = [], waterP = [], accFire = 0, accSmoke = 0, accWater = 0;
  var ready = false;
  function clearTimes() { T_APPEAR = T_PUMP = T_HIT = T_OUT = T_BOUNCE = T_SWAP = T_SPRAYEND = T_SIREN_END = Infinity; }
  clearTimes();
  function pctAt() { return fire; }
  function fireI() { return smooth(t / 2) * fire / 100; }
  function metres(a, b) {
    var r = Math.PI / 180, x = (b.lng - a.lng) * r * Math.cos((a.lat + b.lat) / 2 * r), y = (b.lat - a.lat) * r;
    return Math.hypot(x, y) * 6371000;
  }
  function formatDistance(distance) {
    return distance >= 1000 ? (distance / 1000).toFixed(1) + " km" : Math.round(distance) + " m";
  }
  function bearing(a, b) { return Math.atan2((b.lng - a.lng) * Math.cos(a.lat * Math.PI / 180), b.lat - a.lat) * 180 / Math.PI; }
  function pixel(g) {
    if (typeof opt.project === "function") return opt.project(g);
    return view.getProjection().fromLatLngToContainerPixel(new google.maps.LatLng(g.lat, g.lng));
  }
  /* map pixel -> animation ground plane (origin = fire) */
  function world(g) { var p = pixel(g); return { x: (p.x - OX) / cam.zoom, y: (p.y - OY) / (cam.zoom * cosP) }; }
  function truckState() {
    var visible = !!truckGeo, pos = { x: 0, y: 0, h: 0 };
    if (visible) {
      var w = world(truckGeo), direction = typeof opt.screenHeading === "function" ? opt.screenHeading(truckGeo, heading) : heading;
      var a = (direction - 90) * Math.PI / 180;
      pos = { x: w.x, y: w.y, h: Math.atan2(Math.sin(a) / cosP, Math.cos(a)) };
    }
    return { s: travelled, pos: pos, dep: dep, moving: mode === "auto" && !pumping && fire > 0 && !routeComplete, pump: visible && (pumping || t < T_SPRAYEND && T_OUT !== Infinity), visible: visible, meters: visible ? metres(truckGeo, fireGeo) : 0 };
  }
  function setPump(on) {
    on = !!on && !!truckGeo && fire > 0;
    if (on === pumping) return;
    pumping = on; T_PUMP = on ? t : Infinity; T_HIT = T_PUMP + 0.55;
  }
  function drive(dt) {
    if (mode !== "auto" || pumping || fire <= 0 || routeComplete) return;
    if (metres(truckGeo, fireGeo) <= opt.stopMeters) { routeComplete = true; return; }
    travelled += opt.speed * dt;
    var rest = travelled;
    for (var i = 1; i < path.length; i++) {
      var len = metres(path[i - 1], path[i]);
      if (rest <= len && len > 0) {
        var u = rest / len;
        truckGeo = { lat: lerp(path[i - 1].lat, path[i].lat, u), lng: lerp(path[i - 1].lng, path[i].lng, u) };
        heading = bearing(path[i - 1], path[i]); return;
      }
      rest -= len;
    }
    truckGeo = path[path.length - 1]; routeComplete = true;
  }
  function drawRoute(st) {
    if (mode !== "auto" || !st.visible || fire <= 0 || path.length < 2) {
      if (typeof opt.onRoute === "function") opt.onRoute([]);
      return;
    }
    var route = remainingRouteFromPosition(path, travelled, truckGeo, metres);
    var clippedRoute = [route[0]];
    for (var i = 1; i < route.length; i++) {
      var point = route[i];
      if (metres(point, fireGeo) <= opt.stopMeters) {
        var previous = clippedRoute[clippedRoute.length - 1];
        if (metres(previous, fireGeo) > opt.stopMeters) {
          var low = 0, high = 1;
          for (var step = 0; step < 16; step++) {
            var mid = (low + high) / 2;
            var candidate = {
              lat: lerp(previous.lat, point.lat, mid),
              lng: lerp(previous.lng, point.lng, mid)
            };
            if (metres(candidate, fireGeo) > opt.stopMeters) low = mid;
            else high = mid;
          }
          clippedRoute.push({
            lat: lerp(previous.lat, point.lat, low),
            lng: lerp(previous.lng, point.lng, low)
          });
        }
        break;
      }
      clippedRoute.push(point);
    }
    route = clippedRoute;
    var lastRoutePoint = route[route.length - 1];
    if (metres(lastRoutePoint, fireGeo) > 0.5) route.push(fireGeo);
    if (typeof opt.onRoute === "function") {
      opt.onRoute(route);
    } else if (route.length >= 2) {
      var pts = route.map(world);
      ctx.save(); ctx.lineCap = ctx.lineJoin = "round";
      ctx.beginPath(); pts.forEach(function (p, k) { var q = P(p.x, p.y, 0); if (k) ctx.lineTo(q[0], q[1]); else ctx.moveTo(q[0], q[1]); });
      ctx.strokeStyle = "rgba(12,18,25,.9)"; ctx.lineWidth = 9; ctx.stroke();
      ctx.strokeStyle = "#ffd43b"; ctx.lineWidth = 7; ctx.shadowColor = "#ffbf00"; ctx.shadowBlur = 10; ctx.stroke();
      ctx.restore();
    }
  }
  function ladderGeom(st) {
    var h = st.pos.h, c = Math.cos(h), s = Math.sin(h);
    var bx = st.pos.x + (-7) * TS * c, by = st.pos.y + (-7) * TS * s, bz = 11.6 * TS;
    var bearing = Math.atan2(F.y - by, F.x - bx);
    var dh = Math.atan2(Math.sin(bearing - h), Math.cos(bearing - h));
    var ang = h + dh * st.dep, el = lerp(0.045, 0.5, st.dep), ext = lerp(23, 52, st.dep) * TS / 1.5;
    var hz = ext * Math.cos(el);
    return { bx: bx, by: by, bz: bz, ang: ang, tx: bx + Math.cos(ang) * hz, ty: by + Math.sin(ang) * hz, tz: bz + ext * Math.sin(el) };
  }

  var TS = 2;
  var LX = -0.55, LY = -0.83;
  function obox(T, lx0, lx1, ly0, ly1, z0, z1, top, side, front) {
    var c = [[lx0, ly0], [lx1, ly0], [lx1, ly1], [lx0, ly1]].map(function (q) { return T(q[0], q[1]); });
    var ccx = (c[0][0] + c[2][0]) / 2, ccy = (c[0][1] + c[2][1]) / 2;
    var walls = [];
    for (var i = 0; i < 4; i++) {
      var a = c[i], b = c[(i + 1) % 4], mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
      var nl = Math.hypot(mx - ccx, my - ccy) || 1;
      walls.push({ a: a, b: b, i: i, D: P(mx, my, (z0 + z1) / 2)[3], f: 0.7 + 0.3 * (((mx - ccx) * LX + (my - ccy) * LY) / nl) });
    }
    walls.sort(function (p, q) { return q.D - p.D; });
    for (var k = 0; k < 4; k++) {
      var w = walls[k], base = (w.i === 1 && front) ? front : side;
      poly([[w.a[0], w.a[1], z0], [w.b[0], w.b[1], z0], [w.b[0], w.b[1], z1], [w.a[0], w.a[1], z1]], shade(base, (w.i === 1 && front) ? 1 : w.f));
    }
    poly([[c[0][0], c[0][1], z1], [c[1][0], c[1][1], z1], [c[2][0], c[2][1], z1], [c[3][0], c[3][1], z1]], top);
  }
  var ID = function (x, y) { return [x, y]; };

  /* ---------------- pin ---------------- */
  var RED_PATH = new Path2D("M353 908 L160 595 C120 530 102 470 102 410 A266 266 0 0 1 634 410 C634 470 616 530 576 595 L383 908 Q368 930 353 908 Z M262 418 a106 106 0 1 0 212 0 a106 106 0 1 0 -212 0 Z");
  var BLUE_PATH = new Path2D("M368 1042 C250 890 100 650 48 492 C35 450 27 412 27 376 A341 341 0 0 1 709 376 C709 412 701 450 688 492 C636 650 486 890 368 1042 Z M200 376 a168 168 0 1 0 336 0 a168 168 0 1 0 -336 0 Z");
  var KF = [
    [0, -120, .94, 1.10, -16, 0], [.38, 0, .96, 1.06, 2, 1], [.44, 0, 1.14, .80, 3, 2],
    [.62, -26, .97, 1.04, 7, 0], [.80, 0, 1.07, .92, -3, 1], [.90, -5, .99, 1.01, -1, 0], [1, 0, 1, 1, 0, 2]
  ];
  function pose(u) {
    u = clamp(u);
    var i = 0; while (i < KF.length - 2 && u > KF[i + 1][0]) i++;
    var a = KF[i], b = KF[i + 1], v = (u - a[0]) / (b[0] - a[0]);
    var e = a[5] === 0 ? v * v : a[5] === 1 ? 1 - (1 - v) * (1 - v) : smooth(v);
    return { ty: lerp(a[1], b[1], e), sx: lerp(a[2], b[2], e), sy: lerp(a[3], b[3], e), rz: lerp(a[4], b[4], e) * Math.PI / 180 };
  }
  function pinState(tt) {
    var u, blue = tt >= T_SWAP;
    if (tt >= T_BOUNCE && tt < T_BOUNCE + 1.1) u = 0.38 + 0.62 * ((tt - T_BOUNCE) / 1.1);
    else u = clamp(tt / T_DROP);
    var ps = pose(u), spin = 0;
    var since = tt >= T_BOUNCE + 1.1 ? tt - (T_BOUNCE + 1.1) + 0.2 : tt - 1.8;
    if (since > 0) { var ph = (since % 5) / 5; if (ph < 0.45) { var q = ph / 0.45; spin = (q < .5 ? 2 * q * q : 1 - 2 * (1 - q) * (1 - q)) * TAU; } }
    ps.sx *= Math.cos(spin);
    ps.alpha = tt >= T_BOUNCE ? 1 : clamp(u / 0.08);
    ps.blue = blue;
    return ps;
  }

    function circlePts(x, y, r, z) { var a = []; for (var i = 0; i < 44; i++) a.push([x + Math.cos(i / 44 * TAU) * r, y + Math.sin(i / 44 * TAU) * r, z]); return a; }
  function drawFireGround() {
    var sc = smooth((t - 3) / 8) * 0.62;
    if (sc > 0) { poly(circlePts(F.x, F.y, 46, 0.05), "rgba(8,6,5," + sc + ")"); }
    var I = fireI(t);
    if (I > 0.01) {
      var q = P(F.x, F.y, 0), rad = 76 * q[2] * cam.zoom * (0.35 + I);
      ctx.save(); ctx.globalCompositeOperation = "lighter";
      ctx.translate(q[0], q[1]); ctx.scale(1, 0.62);
      var g = ctx.createRadialGradient(0, 0, 0, 0, 0, rad);
      g.addColorStop(0, "rgba(255,150,40," + (0.7 * I) + ")"); g.addColorStop(0.5, "rgba(255,70,20," + (0.3 * I) + ")"); g.addColorStop(1, "rgba(255,40,10,0)");
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(0, 0, rad, 0, TAU); ctx.fill(); ctx.restore();
    }
    /* ripples on the ground plane */
    var bm = smooth((t - T_SWAP) / 0.5);
    var col = [Math.round(lerp(238, 26, bm)), Math.round(lerp(59, 155, bm)), Math.round(lerp(47, 255, bm))];
    for (var i = 0; i < 3; i++) {
      var tt = t - 0.62 - i * 0.45; if (tt < 0) continue;
      var u = (tt % 2.4) / 2.4, r = lerp(30, 92, 1 - Math.pow(1 - u, 1.8));
      var al = u < 0.1 ? u / 0.1 * 0.85 : 0.85 * (1 - (u - 0.1) / 0.9);
      poly(circlePts(F.x, F.y, r, 0.2), "rgba(" + col + "," + (al * 0.14) + ")", "rgba(" + col + "," + al + ")", 2.4);
    }
    /* pin contact shadow */
    var ps = pinState(t), sh = P(F.x, F.y, 0), k = pinH() / 50, hgt = clamp(1 + ps.ty * k / 140, 0.3, 1.3);
    ctx.save(); ctx.translate(sh[0], sh[1]); ctx.scale(1, 0.33);
    var gg = ctx.createRadialGradient(0, 0, 0, 0, 0, 20 * k * hgt);
    gg.addColorStop(0, "rgba(0,0,0," + (0.8 * ps.alpha) + ")"); gg.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = gg; ctx.beginPath(); ctx.arc(0, 0, 20 * k * hgt, 0, TAU); ctx.fill(); ctx.restore();
  }
  function pinH() { return clamp(W * 0.046, 38, 64); }
  function pinZ() { return lerp(112, 40, smooth((t - T_OUT + 1) / 1.1)); }
  function drawPin() {
    var ps = pinState(t), q = P(F.x, F.y, pinZ()), h = pinH(), k = h / 50;
    ctx.save();
    ctx.globalAlpha = ps.alpha;
    ctx.translate(q[0], q[1] + ps.ty * k); ctx.rotate(ps.rz);
    var sc = ps.blue ? h / 1007 : h / 775;
    ctx.scale(ps.sx * sc, ps.sy * sc);
    if (ps.blue) { ctx.translate(-368, -1042); ctx.fillStyle = "#0390ff"; ctx.fill(BLUE_PATH, "evenodd"); }
    else { ctx.translate(-368, -919); ctx.fillStyle = "#fd1217"; ctx.fill(RED_PATH, "evenodd"); }
    ctx.restore();
  }

  function facing(nx, ny, nz) { return (nx * sC + ny * cC) * sinP + nz * cosP > 0.02; }
  function line3(a, b, col, w) {
    var p = P(a[0], a[1], a[2]), q = P(b[0], b[1], b[2]);
    ctx.strokeStyle = col; ctx.lineWidth = Math.max(0.6, w * p[2] * cam.zoom);
    ctx.beginPath(); ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]); ctx.stroke();
  }
  function glow(x, y, z, r, rgb, a) {
    var q = P(x, y, z), rr = Math.max(1, r * q[2] * cam.zoom);
    var g = ctx.createRadialGradient(q[0], q[1], 0, q[0], q[1], rr);
    g.addColorStop(0, "rgba(" + rgb + "," + a + ")"); g.addColorStop(1, "rgba(" + rgb + ",0)");
    ctx.globalCompositeOperation = "lighter"; ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(q[0], q[1], rr, 0, TAU); ctx.fill(); ctx.globalCompositeOperation = "source-over";
  }
  function drawTruck(st) {
    var x = st.pos.x, y = st.pos.y, h = st.pos.h, c = Math.cos(h), s = Math.sin(h), S = TS;
    function V(lx, ly, lz) { return [x + (lx * c - ly * s) * S, y + (lx * s + ly * c) * S, lz * S]; }
    function face(pts, fill, line) { poly(pts.map(function (p) { return V(p[0], p[1], p[2]); }), fill, line, 0.7); }
    function lit(col, nx, ny) { var wx = nx * c - ny * s, wy = nx * s + ny * c; return shade(col, 0.78 + 0.22 * (wx * LX + wy * LY)); }
    var vis = { f: facing(c, s, 0), b: facing(-c, -s, 0), r: facing(-s, c, 0), l: facing(s, -c, 0) };
    /* side(sd): draw a rectangle on the visible long side */
    var sd = vis.r ? 1 : -1;
    function side(x0, x1, z0, z1, fill, yy, line) { var Y = sd * (yy || 5.62); face([[x0, Y, z0], [x1, Y, z0], [x1, Y, z1], [x0, Y, z1]], fill, line); }
    function end(X, y0, y1, z0, z1, fill, line) { face([[X, y0, z0], [X, y1, z0], [X, y1, z1], [X, y0, z1]], fill, line); }
    function box(x0, x1, y0, y1, z0, z1, col, top) {
      if (vis.f) end(x1, y0, y1, z0, z1, lit(col, 1, 0));
      if (vis.b) end(x0, y0, y1, z0, z1, lit(col, -1, 0));
      if (vis.r) face([[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]], lit(col, 0, 1));
      if (vis.l) face([[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]], lit(col, 0, -1));
      face([[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]], top || col);
    }
    function wheel(wx, ws) {
      function ring(r, yy) { var a = []; for (var i = 0; i < 20; i++) a.push([wx + Math.cos(i / 20 * TAU) * r, yy, 3.1 + Math.sin(i / 20 * TAU) * r]); return a; }
      for (var k = 0; k <= 4; k++) face(ring(3.15, ws * (4.1 + k * 0.45)), k === 4 ? "#17191b" : "#0b0c0d");
      var Y = ws * 5.95;
      face(ring(1.9, Y), "#c4cacd", "#6d7478"); face(ring(1.15, Y), "#7f878b");
      var spin = st.s / (3.1 * S);
      for (var n = 0; n < 6; n++) { var an = spin + n / 6 * TAU; line3(V(wx, Y, 3.1), V(wx + Math.cos(an) * 1.75, Y, 3.1 + Math.sin(an) * 1.75), "#e8ecee", 0.35 * S); }
      face(ring(0.5, Y), "#2c3033");
    }
    /* soft shadow */
    for (var k = 3; k >= 0; k--) { var g = k * 0.8; poly([[-15 - g, -6 - g], [14 + g, -6 - g], [14 + g, 6 + g], [-15 - g, 6 + g]].map(function (p) { var v = V(p[0], p[1], 0); return [v[0] + 5, v[1] + 6, 0.05]; }), "rgba(0,0,0,.16)"); }
    if (st.moving) {
      ctx.globalCompositeOperation = "lighter";
      [-3.4, 3.4].forEach(function (o) { poly([V(14, o, 0), V(44, o * 3.2, 0), V(44, o * 0.2, 0)], "rgba(255,240,190,.12)"); });
      ctx.globalCompositeOperation = "source-over";
    }
    wheel(-9.5, -sd); wheel(-2.8, -sd); wheel(9, -sd);
    box(-14.6, 13.8, -4.4, 4.4, 2.2, 4, "#22262a");
    /* outriggers */
    if (st.dep > 0.02) [-13.6, 1.4].forEach(function (ox) {
      [-1, 1].forEach(function (os) {
        var oy = os * (5 + 4.2 * st.dep);
        line3(V(ox, os * 4, 3.2), V(ox, oy, 3.2), "#aab1b5", 1.3 * S);
        line3(V(ox, oy, 3.2), V(ox, oy, 3.2 * (1 - st.dep)), "#d5dadd", 0.9 * S);
        line3(V(ox - 1, oy, 3.2 * (1 - st.dep)), V(ox + 1, oy, 3.2 * (1 - st.dep)), "#33383c", 1.1 * S);
      });
    });
    function rear() {
      box(-14.5, 2.2, -5.5, 5.5, 4, 10.6, "#d3181f", "#8d9498");
      [[-14, -11.9], [-7.1, -5.2], [-0.4, 1.8]].forEach(function (p) {
        side(p[0], p[1], 4.6, 10, "#aeb5b9", 5.62, "#61686c");
        for (var z = 5.2; z < 10; z += 0.65) line3(V(p[0], sd * 5.64, z), V(p[1], sd * 5.64, z), "rgba(60,66,72,.65)", 0.14 * S);
        side(p[0] + 0.3, p[1] - 0.3, 4.9, 5.25, "#40464a", 5.66);
      });
      side(-14.5, 2.2, 6.5, 7.35, "#f4efe0", 5.68);
      for (var m = -14; m < 1.6; m += 1.5) side(m, m + 0.7, 4.05, 4.5, "#ffd23f", 5.7);
      /* wheel arches */
      [-9.5, -2.8].forEach(function (wx) { var a = []; for (var i = 0; i <= 12; i++) a.push([wx + Math.cos(i / 12 * Math.PI) * 3.75, sd * 5.72, 3.1 + Math.sin(i / 12 * Math.PI) * 3.75]); face(a, "#121416"); });
      if (vis.b) { end(-14.55, -4.2, 4.2, 5, 9.8, "#9da4a8", "#4c5256"); for (var q = -4; q <= 4; q += 1.6) line3(V(-14.6, q, 4.4), V(-14.6, q + 0.8, 10), "#ffd23f", 0.4 * S); end(-14.62, -5.3, -4.2, 5, 6.4, "#ff3b30"); end(-14.62, 4.2, 5.3, 5, 6.4, "#ff3b30"); }
      /* roof rails */
      [-5.2, 5.2].forEach(function (ry) { line3(V(-14, ry, 12), V(1.8, ry, 12), "#e3e7e9", 0.35 * S); for (var p = -14; p <= 2; p += 3.15) line3(V(p, ry, 10.6), V(p, ry, 12), "#c3c9cc", 0.3 * S); });
    }
    function cab() {
      box(2.8, 13.6, -5.5, 5.5, 4, 9.4, "#d9171e");
      /* sloped upper cab */
      var z0 = 9.4, z1 = 14.4, xt = 11.8;
      var up = { r: [[2.8, 5.5, z0], [13.6, 5.5, z0], [xt, 5.2, z1], [2.8, 5.2, z1]] };
      if (vis.b) face([[2.8, -5.5, z0], [2.8, 5.5, z0], [2.8, 5.2, z1], [2.8, -5.2, z1]], lit("#c8151c", -1, 0));
      if (vis.r || vis.l) face(up.r.map(function (p) { return [p[0], sd * p[1], p[2]]; }), lit("#d9171e", 0, sd));
      if (vis.f) {
        face([[13.6, -5.5, z0], [13.6, 5.5, z0], [xt, 5.2, z1], [xt, -5.2, z1]], lit("#e41d24", 1, 0));
        face([[13.45, -4.8, 9.9], [13.45, 4.8, 9.9], [12.05, 4.6, 13.7], [12.05, -4.6, 13.7]], "#25415a", "#0d1013");
        face([[13.4, -4.2, 10.1], [13.4, -2.2, 10.1], [12.1, 0.4, 13.5], [12.1, -1.6, 13.5]], "rgba(200,232,255,.3)");
        line3(V(13.48, 0, 9.9), V(12.08, 0, 13.7), "#0d1013", 0.35 * S);
        end(13.65, -3.4, 3.4, 5.4, 8.2, "#2b3034", "#c9cfd2");
        for (var z = 5.9; z < 8.1; z += 0.55) line3(V(13.7, -3.2, z), V(13.7, 3.2, z), "#b9c0c4", 0.2 * S);
        end(13.68, -5.5, 5.5, 8.5, 9.2, "#f4efe0");
      }
      [[3.4, 6.7, 6.4], [7.2, 12.2, 11.1]].forEach(function (w) {
        face([[w[0], sd * 5.64, 9.8], [w[1], sd * 5.64, 9.8], [w[2], sd * 5.4, 13.5], [w[0], sd * 5.4, 13.5]], "#22394f", "#0d1013");
        face([[w[0] + 0.5, sd * 5.65, 10], [w[0] + 1.4, sd * 5.65, 10], [w[0] + 2.7, sd * 5.45, 13.3], [w[0] + 1.8, sd * 5.45, 13.3]], "rgba(200,232,255,.28)");
      });
      [3.1, 6.95, 12.6].forEach(function (dx) { line3(V(dx, sd * 5.65, 4.4), V(dx, sd * 5.65, 9.5), "rgba(60,0,4,.8)", 0.18 * S); });
      line3(V(5.2, sd * 5.7, 8.8), V(6.4, sd * 5.7, 8.8), "#e9edef", 0.35 * S); line3(V(7.5, sd * 5.7, 8.8), V(8.7, sd * 5.7, 8.8), "#e9edef", 0.35 * S);
      side(2.8, 13.6, 6.5, 7.35, "#f4efe0", 5.66);
      var a = []; for (var i = 0; i <= 12; i++) a.push([9 + Math.cos(i / 12 * Math.PI) * 3.75, sd * 5.7, 3.1 + Math.sin(i / 12 * Math.PI) * 3.75]); face(a, "#121416");
      face([[2.8, -5.2, z1], [xt, -5.2, z1], [xt, 5.2, z1], [2.8, 5.2, z1]], "#eceff0", "#9aa1a5");
      box(13.4, 14.8, -5.8, 5.8, 2.6, 4.7, "#c9cfd2", "#e6eaec");
      if (vis.f) { [-4.5, 4.5].forEach(function (o) { end(14.85, o - 0.8, o + 0.8, 3.1, 4.2, "#fff6cf", "#555"); if (st.moving) { var v = V(15, o, 3.7); glow(v[0], v[1], v[2], 4.5 * S, "255,244,200", 0.6); } }); }
      /* mirrors */
      [-1, 1].forEach(function (m) { line3(V(13, m * 5.3, 11.5), V(14.4, m * 6.9, 11.8), "#1b1e20", 0.35 * S); line3(V(14.4, m * 6.9, 12.8), V(14.4, m * 6.9, 9.9), "#15181a", 0.95 * S); });
      var on = t >= T_APPEAR && t < T_SIREN_END, fl = Math.floor(t * 7) % 2 === 0;
      box(8.2, 10.4, -4.8, -1.4, 14.4, 15.7, on && fl ? "#ff6055" : "#8b201b");
      box(8.2, 10.4, 1.4, 4.8, 14.4, 15.7, on && !fl ? "#58b4ff" : "#1d4268");
      box(8.4, 10.2, -1.4, 1.4, 14.4, 15.3, "#d7dcdf");
      if (on) { var v = V(9.3, fl ? -3.1 : 3.1, 16); glow(v[0], v[1], v[2], 11 * S, fl ? "255,60,50" : "60,160,255", 0.55); }
    }
    var parts = [{ f: rear, D: P.apply(null, V(-6, 0, 7))[3] }, { f: cab, D: P.apply(null, V(8, 0, 7))[3] }];
    parts.sort(function (a, b) { return b.D - a.D; }); parts[0].f(); parts[1].f();
    wheel(-9.5, sd); wheel(-2.8, sd); wheel(9, sd);
    /* turntable and truss ladder */
    box(-9.6, -4.4, -2.8, 2.8, 10.6, 11.8, "#585f63", "#7d858a");
    var lg = ladderGeom(st), nx = -Math.sin(lg.ang) * 1.7 * S, ny = Math.cos(lg.ang) * 1.7 * S;
    function L(u, w, up) { return [lerp(lg.bx, lg.tx, u) + nx * w, lerp(lg.by, lg.ty, u) + ny * w, lerp(lg.bz, lg.tz, u) + up * S]; }
    ctx.lineCap = "round";
    line3(V(-3.4, 0, 10.8), L(0.34, 0, 0), "#c9ced1", 1.2 * S);
    var N = 15;
    [-sd, sd].forEach(function (w) {
      if (w === sd) for (var r = 0; r <= N; r++) line3(L(r / N, -1, 0), L(r / N, 1, 0), "#aab2b6", 0.35 * S);
      line3(L(0, w, 0), L(1, w, 0), "#dfe4e6", 0.75 * S);
      line3(L(0, w, 2.6), L(1, w, 2.2), "#f3f5f6", 0.5 * S);
      for (var i = 0; i < N; i++) { line3(L(i / N, w, 0), L((i + 0.5) / N, w, 2.4), "#b9c0c4", 0.28 * S); line3(L((i + 0.5) / N, w, 2.4), L((i + 1) / N, w, 0), "#b9c0c4", 0.28 * S); }
    });
    line3(L(0.97, -1.2, 1), L(0.97, 1.2, 1), "#d3181f", 2 * S);
    line3(L(0.97, 0, 1), L(1.04, 0, 0.4), "#30363a", 1.1 * S);
  }

  function rrect(x, y, w, h, r) {
    ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
  }
  function tag(x, y, l1, l2, col, c2, align) {
    var fs = Math.round(clamp(W / 160, 9, 12));
    ctx.font = "700 " + fs + "px " + UI; var w1 = ctx.measureText(l1).width;
    ctx.font = "600 " + (fs - 2) + "px " + MONO; var w2 = ctx.measureText(l2).width;
    var w = Math.max(w1, w2) + 12, h = fs * 2 + 10;
    var bx = align === "center" ? x - w / 2 : align === "right" ? x - w : x; bx = clamp(bx, 6, W - w - 6);
    var by = clamp(y, 6, H - h - 6);
    ctx.save();
    ctx.shadowColor = "rgba(0,0,0,.8)"; ctx.shadowBlur = 8; ctx.shadowOffsetY = 2;
    rrect(bx, by, w, h, 5); ctx.fillStyle = "rgba(4,11,24,.97)"; ctx.fill();
    ctx.shadowColor = "transparent"; ctx.shadowBlur = 0; ctx.shadowOffsetY = 0;
    ctx.strokeStyle = col; ctx.lineWidth = 1.2; ctx.stroke();
    ctx.fillStyle = "#fff"; ctx.font = "800 " + fs + "px " + UI; ctx.textBaseline = "top"; ctx.fillText(l1, bx + 6, by + 4);
    ctx.fillStyle = c2; ctx.font = "700 " + (fs - 2) + "px " + MONO; ctx.fillText(l2, bx + 6, by + 5 + fs); ctx.textBaseline = "alphabetic";
    ctx.restore();
  }
  function drawTags(st) {
    var d = formatDistance(st.meters), pct = Math.round(pctAt(t));
    var fq = P(F.x, F.y, 0);
    var l1, l2, col, c2;
    if (t < T_PUMP) { l1 = st.visible ? "FIRE SIGNAL • " + d : "FIRE SIGNAL"; l2 = "SOS RECEIVED"; col = "rgba(255,90,60,.9)"; c2 = "#ff9b86"; }
    else if (t < T_OUT) { l1 = "SPRAYING • " + d + " • " + pct + "%"; l2 = "WATER ON TARGET"; col = "rgba(255,150,60,.9)"; c2 = "#ffc247"; }
    else { l1 = st.visible ? "FIRE OUT • " + d : "FIRE OUT"; l2 = "AREA SAFE"; col = "rgba(26,155,255,.95)"; c2 = "#7cc4ff"; }
    if (t > 0.9) {
      var labelFontSize = Math.round(clamp(W / 160, 9, 12));
      ctx.font = "700 " + labelFontSize + "px " + UI;
      var labelWidth = ctx.measureText(l1).width;
      ctx.font = "600 " + (labelFontSize - 2) + "px " + MONO;
      labelWidth = Math.max(labelWidth, ctx.measureText(l2).width) + 12;
      var labelHeight = labelFontSize * 2 + 10;
      var truckPoint = st.visible ? P(st.pos.x, st.pos.y, 0) : null;
      var dx = truckPoint ? truckPoint[0] - fq[0] : 1;
      var dy = truckPoint ? truckPoint[1] - fq[1] : 0;
      var length = Math.hypot(dx, dy) || 1;
      var midpoint = truckPoint
        ? { x: (truckPoint[0] + fq[0]) / 2, y: (truckPoint[1] + fq[1]) / 2 }
        : fq;
      var gap = labelHeight / 2 + 16;
      var nx = -dy / length, ny = dx / length;
      var candidates = [
        { x: midpoint.x + nx * gap, y: midpoint.y + ny * gap },
        { x: midpoint.x - nx * gap, y: midpoint.y - ny * gap }
      ];
      var best = null, bestRoom = -Infinity;
      candidates.forEach(function (point) {
        var align = point.x >= midpoint.x ? "left" : "right";
        var left = clamp(align === "left" ? point.x : point.x - labelWidth, 6, W - labelWidth - 6);
        var top = clamp(point.y - labelHeight / 2, 6, H - labelHeight - 6);
        var room = Math.min(left, W - left - labelWidth, top, H - top - labelHeight);
        var clearance = Infinity;
        for (var i = 1; i < path.length; i++) {
          var start = world(path[i - 1]), end = world(path[i]);
          var screenStart = P(start.x, start.y, 0), screenEnd = P(end.x, end.y, 0);
          for (var sample = 0; sample <= 4; sample++) {
            var u = sample / 4;
            var px = lerp(screenStart[0], screenEnd[0], u);
            var py = lerp(screenStart[1], screenEnd[1], u);
            var boxDx = Math.max(left - px, 0, px - left - labelWidth);
            var boxDy = Math.max(top - py, 0, py - top - labelHeight);
            clearance = Math.min(clearance, Math.hypot(boxDx, boxDy));
          }
        }
        var score = room + Math.min(clearance, 60);
        if (score > bestRoom) {
          best = { x: align === "left" ? left : left + labelWidth, y: top, align: align };
          bestRoom = score;
        }
      });
      ctx.globalAlpha = smooth((t - 0.9) / 0.5);
      tag(best.x, best.y, l1, l2, col, c2, best.align);
      ctx.globalAlpha = 1;
    }
    if (st.visible) {
      var tq = P(st.pos.x, st.pos.y, 48), on = t >= T_PUMP && t < T_SPRAYEND;
      tag(tq[0] + 18 * cam.zoom, tq[1] - 44 * cam.zoom, "FIRE TRUCK • UNIT 1", (on ? "PUMP ON" : "PUMP OFF") + " • " + d, "rgba(120,170,255,.8)", on ? "#5bff9a" : "#ff8f86", "left");
    }
  }

    function waterPos(p, u) {
    return [lerp(p.x0, p.x1, u), lerp(p.y0, p.y1, u), lerp(p.z0, p.z1, u) + 16 * 4 * u * (1 - u)];
  }

  /* ---------- procedural flames + burning house ---------- */
  var NS = 128, noise = new Float32Array(NS * NS);
  (function () {
    var rr = rng(99);
    [[8, .5], [16, .27], [32, .15], [64, .08]].forEach(function (o) {
      var n = o[0], g = []; for (var i = 0; i < n * n; i++) g.push(rr());
      for (var y = 0; y < NS; y++) for (var x = 0; x < NS; x++) {
        var fx = x / NS * n, fy = y / NS * n, ix = fx | 0, iy = fy | 0, u = smooth(fx - ix), v = smooth(fy - iy);
        var a = g[iy * n + ix], b = g[iy * n + (ix + 1) % n], c = g[((iy + 1) % n) * n + ix], d = g[((iy + 1) % n) * n + (ix + 1) % n];
        noise[y * NS + x] += o[1] * lerp(lerp(a, b, u), lerp(c, d, u), v);
      }
    });
  })();
  function nz(x, y) { return noise[((y | 0) & 127) * NS + ((x | 0) & 127)]; }
  var FW = 80, FH = 128;
  var flames = [0, 1, 2, 3].map(function (i) { var c = document.createElement("canvas"); c.width = FW; c.height = FH; var g = c.getContext("2d"); return { c: c, g: g, img: g.createImageData(FW, FH), off: i * 31 }; });
  function genFlames(time) {
    flames.forEach(function (f) {
      var d = f.img.data, k = 0;
      for (var y = 0; y < FH; y++) {
        var v = 1 - y / (FH - 1);
        for (var x = 0; x < FW; x++, k += 4) {
          var u = x / (FW - 1) * 2 - 1;
          var wob = (nz(x * 0.7 + f.off, y * 0.6 + time * 75) - 0.5) * 1.15 * (0.2 + v);
          var n = nz(x * 1.35 + f.off * 2, y * 0.85 + time * 130), n2 = nz(x * 2.6 + f.off, y * 1.7 + time * 205);
          var width = 0.86 * Math.pow(Math.max(0, 1 - v), 0.65) * smooth(v * 5 + 0.3);
          var body = 1 - Math.abs(u + wob) / (width + 0.001);
          var heat = clamp(body * 1.15 + (n - 0.52) * 2.1 + (n2 - 0.5) * 0.9 - v * 0.5) * clamp(body * 3 + 0.4) * smooth(v * 9) * smooth((1 - v) * 4) * smooth((1 - Math.abs(u)) * 5);
          d[k] = clamp(heat * 3.2) * 255;
          d[k + 1] = clamp(heat * 1.75 - 0.22) * 245;
          d[k + 2] = clamp(heat * 2.8 - 1.75) * 220;
          d[k + 3] = clamp(heat * 2.4 - 0.08) * 255;
        }
      }
      f.g.putImageData(f.img, 0, 0);
    });
  }
  /* dx, dy, z, width, height, sprite */
  var SEATS = [
    [-17, -11, 28, 22, 46, 0], [6, -13, 28, 27, 60, 1], [20, -6, 28, 20, 40, 2], [-6, 0, 28, 34, 74, 3], [14, 6, 28, 26, 52, 0],
    [-21, 8, 28, 20, 38, 1], [0, 13, 28, 24, 44, 2], [-14, 22, 15, 11, 22, 3], [14, 22, 15, 11, 25, 1], [0, 22, 3, 10, 18, 0], [-30, 3, 14, 10, 21, 2], [30, -4, 4, 10, 19, 3]
  ];
  function drawFlames() {
    var I = fireI(t); if (I <= 0.01) return;
    genFlames(t);
    glow(F.x, F.y, 18, 105, "255,105,25", 0.34 * I * (0.9 + 0.2 * nz(7, t * 60)));
    var list = SEATS.map(function (e, i) { var q = P(F.x + e[0], F.y + e[1], gz(e[2])); return { e: e, q: q, i: i }; });
    function gz(z) { return Math.max(0, z - 26); }
    list.sort(function (a, b) { return b.q[3] - a.q[3]; });
    list.forEach(function (o) {
      var e = o.e, q = o.q, k = q[2] * cam.zoom;
      var pulse = 0.86 + 0.3 * nz(o.i * 37, t * 42 + o.i * 19);
      var w = e[3] * k * (0.35 + 0.75 * Math.sqrt(I)), h = e[4] * k * (0.18 + 0.82 * I) * pulse;
      ctx.save(); ctx.translate(q[0], q[1]); ctx.transform(1, 0, -0.12 - 0.08 * Math.sin(t * 2.3 + o.i), 1, 0, 0);
      if (o.i % 2) ctx.scale(-1, 1);
      ctx.globalAlpha = clamp(I * 3);
      ctx.drawImage(flames[e[5]].c, -w / 2, -h * 0.94, w, h);
      ctx.globalCompositeOperation = "lighter"; ctx.globalAlpha = 0.38 * clamp(I * 3);
      ctx.drawImage(flames[(e[5] + 2) % 4].c, -w * 0.35, -h * 0.68, w * 0.7, h * 0.72);
      ctx.restore();
    });
    ctx.globalAlpha = 1;
  }
  function puff(rgb) {
    var c = document.createElement("canvas"); c.width = c.height = 96; var g = c.getContext("2d"), im = g.createImageData(96, 96);
    for (var y = 0, k = 0; y < 96; y++) for (var x = 0; x < 96; x++, k += 4) {
      var r = Math.hypot(x - 47.5, y - 47.5) / 47.5, n = nz(x * 1.3 + rgb[0], y * 1.3), s = 0.55 + n * 0.9;
      im.data[k] = rgb[0] * s; im.data[k + 1] = rgb[1] * s; im.data[k + 2] = rgb[2] * s;
      im.data[k + 3] = clamp((1 - r) * 1.7) * clamp(n * 2.4 - 0.55) * 255;
    }
    g.putImageData(im, 0, 0); return c;
  }
  var SMOKE_IMG = puff([66, 60, 57]), STEAM_IMG = puff([225, 234, 242]);
  function sprite(img, p, r, a, rot) {
    var q = P(p.x, p.y, p.z), rr = r * q[2] * cam.zoom;
    ctx.save(); ctx.translate(q[0], q[1]); ctx.rotate(rot); ctx.globalAlpha = a; ctx.drawImage(img, -rr, -rr, rr * 2, rr * 2); ctx.restore();
  }
  function drawSmoke() {
    for (var i = 0; i < smokeP.length; i++) {
      var p = smokeP[i], u = p.age / p.life;
      sprite(p.steam ? STEAM_IMG : SMOKE_IMG, p, p.size * (0.9 + u * 2.6), (p.steam ? 0.62 : 0.7) * Math.sin(Math.PI * clamp(u * 0.92 + 0.04)), p.x * 0.01 + p.size + u * 1.5);
    }
    ctx.globalAlpha = 1;
  }
  /* sparks and embers */
  function drawFire() {
    ctx.globalCompositeOperation = "lighter"; ctx.lineCap = "round";
    for (var i = 0; i < fireP.length; i++) {
      var p = fireP[i], u = p.age / p.life;
      line3([p.x, p.y, p.z], [p.x - p.vx * 0.07, p.y - p.vy * 0.07, p.z - p.vz * 0.07], "rgba(255," + (210 - 150 * u | 0) + ",70," + (1 - u) + ")", p.size);
    }
    ctx.globalCompositeOperation = "source-over";
  }
  function drawWater() {
    ctx.lineCap = "round";
    for (var i = 0; i < waterP.length; i++) {
      var p = waterP[i], u = p.age / p.T;
      var a = waterPos(p, u), b = waterPos(p, Math.max(0, u - 0.07));
      line3(a, b, "rgba(200,232,255," + (0.75 - 0.35 * u) + ")", 0.82 + u * 0.92);
      if (u > 0.82) glow(a[0], a[1], a[2], 7, "190,225,255", 0.2);
    }
  }
  function drawJet(st) {
    if (!st.pump) return;
    var lg = ladderGeom(st), reach = clamp((t - T_PUMP) / 0.55);
    for (var s = -1; s <= 1; s++) {
      var prev = null;
      for (var i = 0; i <= 22; i++) {
        var u = i / 22 * reach, wob = Math.sin(u * 19 - t * 31 + s * 2) * u * 1.4;
        var w = [lerp(lg.tx, F.x, u) + wob + s * u * 4, lerp(lg.ty, F.y, u) + s * u * 3, lerp(lg.tz, 6, u) + 16 * 4 * u * (1 - u) + wob * 0.5];
        if (prev) line3(prev, w, s ? "rgba(150,210,255,.3)" : "rgba(235,248,255,.85)", (s ? 1.15 : 1.7) + u * (s ? 2.8 : 2));
        prev = w;
      }
    }
  }

  function updateParticles(dt, st) {
    var I = fireI(t), i, p;
    if (I > 0.012) {
      accFire += dt * (20 + 60 * I);
      while (accFire >= 1 && fireP.length < 220) {
        accFire -= 1;
        fireP.push({ x: F.x + (Math.random() - 0.5) * 42, y: F.y + (Math.random() - 0.5) * 30, z: 4 + Math.random() * 20, vx: 3 + (Math.random() - 0.5) * 20, vy: (Math.random() - 0.5) * 20, vz: 22 + Math.random() * 38, age: 0, life: 0.7 + Math.random() * 1.5, size: 0.35 + Math.random() * 0.7 });
      }
      accSmoke += dt * (7 + 13 * I);
      while (accSmoke >= 1 && smokeP.length < 220) {
        accSmoke -= 1;
        smokeP.push({ x: F.x + (Math.random() - 0.5) * 34 * I, y: F.y + (Math.random() - 0.5) * 24 * I, z: 18 + 30 * I + Math.random() * 10, vx: 10 + Math.random() * 8, vy: -3 + Math.random() * 4, vz: 17 + Math.random() * 11, age: 0, life: 2.8 + Math.random() * 2, size: 8 + Math.random() * 8, steam: false });
      }
    }
    if (st.pump && t > T_PUMP + 0.5) {
      var lg0 = ladderGeom(st);
      accWater += dt * 230;
      while (accWater >= 1 && waterP.length < 320) {
        accWater -= 1; var ja = Math.random() * TAU, jr = Math.random() * 22;
        waterP.push({ x0: lg0.tx, y0: lg0.ty, z0: lg0.tz, x1: F.x + Math.cos(ja) * jr, y1: F.y + Math.sin(ja) * jr * 0.8, z1: 2 + Math.random() * 12, age: 0, T: 0.5 + Math.random() * 0.14 });
      }
    }
    for (i = fireP.length - 1; i >= 0; i--) { p = fireP[i]; p.age += dt; p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt; p.vx += (Math.random() - 0.5) * 60 * dt; p.vy += (Math.random() - 0.5) * 60 * dt; if (p.age > p.life) fireP.splice(i, 1); }
    for (i = smokeP.length - 1; i >= 0; i--) { p = smokeP[i]; p.age += dt; p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt; if (p.age > p.life) smokeP.splice(i, 1); }
    for (i = waterP.length - 1; i >= 0; i--) {
      p = waterP[i]; p.age += dt;
      if (p.age >= p.T) {
        if (Math.random() < 0.2 && smokeP.length < 220) smokeP.push({ x: p.x1, y: p.y1, z: p.z1, vx: 3 + (Math.random() - 0.5) * 14, vy: (Math.random() - 0.5) * 14, vz: 14 + Math.random() * 16, age: 0, life: 1.1 + Math.random(), size: 5 + Math.random() * 6, steam: true });
        waterP.splice(i, 1);
      }
    }
  }

  function frame(ts) {
    if (!opt.externalFrameLoop) raf = requestAnimationFrame(frame);
    var dt = last ? Math.min(0.05, (ts - last) / 1000) : 0; last = ts;
    if (view && !view.getProjection()) return;
    var r = host.getBoundingClientRect(), dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (r.width !== W || r.height !== H || !ready) { W = r.width; H = r.height; cv.width = W * dpr; cv.height = H * dpr; ready = true; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
    var fp = pixel(fireGeo); OX = fp.x; OY = fp.y; cam.zoom = opt.size; cC = 1; sC = 0;
    t += dt;
    drive(dt);
    if (truckGeo && typeof opt.onPosition === "function") opt.onPosition(truckGeo, heading);
    dep = clamp(dep + (pumping ? dt : -dt) / 1.2);
    if (pumping && t >= T_HIT) {
      fire = Math.max(0, fire - dt * 100 / 6.2);
      if (fire === 0) { pumping = false; T_OUT = t; T_BOUNCE = t + 0.1; T_SWAP = t + 0.53; T_SPRAYEND = t + 0.35; T_SIREN_END = t + 2.2; }
    }
    var st = truckState();
    updateParticles(dt, st);
    drawRoute(st); drawFireGround();
    if (st.visible) drawTruck(st);
    drawSmoke(); drawFlames(); drawFire(); drawJet(st); drawWater(); drawPin(); drawTags(st);
    var phase = fire === 0 ? "safe" : pumping ? "spraying" : mode === "auto" ? "enroute" : mode;
    var info = { phase: phase, fireLeft: Math.round(fire), distance: st.visible ? Math.round(st.meters) : null };
    var key = JSON.stringify(info);
    if (key !== lastKey) { lastKey = key; if (opt.onState) opt.onState(info); }
  }
  function clear() {
    cancelAnimationFrame(raf); raf = 0; last = 0; t = 0; fire = 100; dep = 0; travelled = 0; routeComplete = false; mode = "idle"; pumping = false;
    if (typeof opt.onRoute === "function") opt.onRoute([]);
    fireGeo = truckGeo = null; path = []; fireP.length = smokeP.length = waterP.length = 0; accFire = accSmoke = accWater = 0; lastKey = "";
    clearTimes(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, cv.width, cv.height);
  }
  function needFire() { if (!fireGeo) throw new Error("Call setFire() first"); }
  return {
    /* show a fire at {lat, lng} */
    setFire: function (g) { clear(); fireGeo = g; mode = "alert"; if (!opt.externalFrameLoop) raf = requestAnimationFrame(frame); },
    /* AUTOPILOT button: route is [{lat,lng}, ...] from the truck to the fire */
    startAutopilot: function (route) {
      needFire(); if (!route || route.length < 2) throw new Error("Route needs at least 2 points");
      setPump(false); path = route.slice(); travelled = 0; routeComplete = false; truckGeo = path[0]; heading = bearing(path[0], path[1]); mode = "auto"; T_APPEAR = t; T_SIREN_END = Infinity;
    },
    /* MANUAL button: truck moves only when you call setTruck() */
    startManual: function () { needFire(); setPump(false); mode = "manual"; T_APPEAR = t; T_SIREN_END = Infinity; },
    setTruck: function (g, headingDeg) { needFire(); if (mode !== "manual") return; if (headingDeg !== undefined) heading = headingDeg; else if (truckGeo && metres(truckGeo, g) > 0.5) heading = bearing(truckGeo, g); truckGeo = g; if (pumping && metres(g, fireGeo) > opt.sprayMeters) setPump(false); },
    spray: function (on) { needFire(); if (mode !== "manual" && mode !== "auto") return false; if (on && (!truckGeo || metres(truckGeo, fireGeo) > opt.sprayMeters)) return false; setPump(on); return pumping; },
    tick: function (ts) { if (opt.externalFrameLoop && fireGeo) frame(ts); },
    clear: clear,
    destroy: function () { clear(); if (view) view.setMap(null); cv.remove(); }
  };
}
