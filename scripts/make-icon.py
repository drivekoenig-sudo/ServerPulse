#!/usr/bin/env python3
"""Генератор иконок ServerPulse (только стандартная библиотека Python)."""
import math
import os
import struct
import zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BUILD = os.path.join(ROOT, "build")
ASSETS = os.path.join(ROOT, "src", "assets")
os.makedirs(BUILD, exist_ok=True)
os.makedirs(ASSETS, exist_ok=True)


def hex_rgb(h):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def clamp(v, lo=0.0, hi=1.0):
    return lo if v < lo else hi if v > hi else v


def lerp(a, b, t):
    return a + (b - a) * t


def mix(c1, c2, t):
    return tuple(lerp(c1[i], c2[i], t) for i in range(3))


class Canvas:
    """RGBA-холст с 4x суперсэмплингом; координаты задаются в долях 0..1."""

    def __init__(self, size, ss=4):
        self.size = size
        self.ss = ss
        self.w = size * ss
        self.h = size * ss
        self.buf = bytearray(self.w * self.h * 4)  # straight alpha

    def blend(self, x, y, r, g, b, a):
        if a <= 0 or x < 0 or y < 0 or x >= self.w or y >= self.h:
            return
        i = (y * self.w + x) * 4
        da = self.buf[i + 3] / 255.0
        oa = a + da * (1 - a)
        if oa <= 0:
            return
        self.buf[i] = int(round((r * a + self.buf[i] * da * (1 - a)) / oa))
        self.buf[i + 1] = int(round((g * a + self.buf[i + 1] * da * (1 - a)) / oa))
        self.buf[i + 2] = int(round((b * a + self.buf[i + 2] * da * (1 - a)) / oa))
        self.buf[i + 3] = int(round(clamp(oa) * 255))

    def rounded_rect(self, x0, y0, x1, y1, radius, color_fn):
        k = self.w
        X0, Y0, X1, Y1, R = x0 * k, y0 * k, x1 * k, y1 * k, radius * k
        ix0, iy0 = max(0, int(math.floor(X0))), max(0, int(math.floor(Y0)))
        ix1, iy1 = min(self.w - 1, int(math.ceil(X1))), min(self.h - 1, int(math.ceil(Y1)))
        for y in range(iy0, iy1 + 1):
            for x in range(ix0, ix1 + 1):
                px, py = x + 0.5, y + 0.5
                dx = max(X0 + R - px, 0.0, px - (X1 - R))
                dy = max(Y0 + R - py, 0.0, py - (Y1 - R))
                inside = (dx * dx + dy * dy) <= R * R if (dx > 0 or dy > 0) else True
                if inside:
                    c = color_fn(px / k, py / k)
                    if c and c[3] > 0:
                        self.blend(x, y, c[0], c[1], c[2], c[3])

    def stroke(self, points, width, color_fn, cap_round=True):
        k = self.w
        pts = [(p[0] * k, p[1] * k) for p in points]
        w = width * k
        half = w / 2.0
        for seg in range(len(pts) - 1):
            ax, ay = pts[seg]
            bx, by = pts[seg + 1]
            dx, dy = bx - ax, by - ay
            length = math.hypot(dx, dy)
            if length == 0:
                continue
            ux, uy = dx / length, dy / length
            minx = int(math.floor(min(ax, bx) - half - 1))
            maxx = int(math.ceil(max(ax, bx) + half + 1))
            miny = int(math.floor(min(ay, by) - half - 1))
            maxy = int(math.ceil(max(ay, by) + half + 1))
            for y in range(max(0, miny), min(self.h - 1, maxy) + 1):
                for x in range(max(0, minx), min(self.w - 1, maxx) + 1):
                    px, py = x + 0.5, y + 0.5
                    t = clamp(((px - ax) * ux + (py - ay) * uy) / length)
                    cx, cy = ax + ux * t * length, ay + uy * t * length
                    d = math.hypot(px - cx, py - cy)
                    if d <= half + 0.7:
                        a = clamp(half + 0.5 - d)
                        if a > 0:
                            c = color_fn(px / k, py / k)
                            self.blend(x, y, c[0], c[1], c[2], c[3] * a)
        if cap_round:
            for (cx, cy) in (pts[0], pts[-1]):
                for y in range(max(0, int(cy - half - 1)), min(self.h - 1, int(cy + half + 1)) + 1):
                    for x in range(max(0, int(cx - half - 1)), min(self.w - 1, int(cx + half + 1)) + 1):
                        d = math.hypot(x + 0.5 - cx, y + 0.5 - cy)
                        if d <= half + 0.7:
                            a = clamp(half + 0.5 - d)
                            if a > 0:
                                c = color_fn(x / k, y / k)
                                self.blend(x, y, c[0], c[1], c[2], c[3] * a)

    def to_rgba(self):
        """Даунсэмплинг с учётом альфы (premultiplied average)."""
        S = self.ss
        out = bytearray(self.size * self.size * 4)
        for y in range(self.size):
            for x in range(self.size):
                r = g = b = a = 0.0
                for sy in range(S):
                    for sx in range(S):
                        i = ((y * S + sy) * self.w + (x * S + sx)) * 4
                        pa = self.buf[i + 3] / 255.0
                        r += self.buf[i] * pa
                        g += self.buf[i + 1] * pa
                        b += self.buf[i + 2] * pa
                        a += pa
                n = S * S
                o = (y * self.size + x) * 4
                if a > 0:
                    out[o] = int(round(r / a))
                    out[o + 1] = int(round(g / a))
                    out[o + 2] = int(round(b / a))
                out[o + 3] = int(round(a / n * 255))
        return bytes(out)


def png_bytes(width, height, rgba):
    raw = bytearray()
    stride = width * 4
    for y in range(height):
        raw.append(0)
        raw.extend(rgba[y * stride:(y + 1) * stride])

    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    return (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(bytes(raw), 9))
            + chunk(b"IEND", b""))


def make_icon(size, tray=False, accent_hex=None):
    ss = 4 if size <= 256 else 2
    c = Canvas(size, ss=ss)

    if tray:
        acc = hex_rgb(accent_hex or "#22C55E")
        bg1, bg2 = hex_rgb("#0B1220"), hex_rgb("#16233A")

        def bg(u, v):
            col = mix(bg1, bg2, clamp(v * 0.7 + u * 0.3))
            return (col[0], col[1], col[2], 1.0)

        # Тёмная подложка с цветной рамкой-индикатором статуса.
        c.rounded_rect(0.03, 0.03, 0.97, 0.97, 0.26, lambda u, v: (acc[0], acc[1], acc[2], 1.0))
        c.rounded_rect(0.115, 0.115, 0.885, 0.885, 0.20, bg)

        def line(u, v):
            t = clamp((u - 0.16) / 0.68)
            col = mix(acc, (255, 255, 255), 0.18 + 0.30 * t)
            return (col[0], col[1], col[2], 1.0)

        pts = [(0.21, 0.55), (0.38, 0.55), (0.46, 0.36), (0.54, 0.72), (0.62, 0.28), (0.70, 0.58), (0.79, 0.55)]
        c.stroke(pts, 0.085, line)
    else:
        bg1, bg2 = hex_rgb("#0A1324"), hex_rgb("#132743")
        edge = hex_rgb("#93C5FD")
        glow_col = hex_rgb("#22C55E")

        def bg(u, v):
            col = mix(bg1, bg2, clamp(v * 0.78 + u * 0.22))
            # Мягкое изумрудное свечение в центре.
            d = math.hypot((u - 0.48) / 0.62, (v - 0.56) / 0.62)
            g = max(0.0, 1 - d) ** 2 * 0.16
            col = mix(col, glow_col, g)
            return (col[0], col[1], col[2], 1.0)

        # Тонкая светлая рамка + тёмная подложка.
        c.rounded_rect(0.02, 0.02, 0.98, 0.98, 0.235, lambda u, v: (edge[0], edge[1], edge[2], 0.34))
        c.rounded_rect(0.037, 0.037, 0.963, 0.963, 0.215, bg)

        green = hex_rgb("#34D399")
        cyan = hex_rgb("#38BDF8")

        def wave(u, v):
            t = clamp((u - 0.13) / 0.74)
            col = mix(green, cyan, t)
            return (col[0], col[1], col[2], 1.0)

        def wave_glow(u, v):
            t = clamp((u - 0.13) / 0.74)
            col = mix(green, cyan, t)
            return (col[0], col[1], col[2], 0.16)

        pts = [(0.15, 0.55), (0.32, 0.55), (0.405, 0.375), (0.49, 0.725), (0.58, 0.26), (0.665, 0.63), (0.73, 0.55), (0.85, 0.55)]
        c.stroke(pts, 0.17, wave_glow)
        c.stroke(pts, 0.082, wave)

        # Точка «live» в правом верхнем углу.
        def dot(u, v):
            return (134, 239, 172, 1.0)

        c.stroke([(0.73, 0.225), (0.73, 0.225)], 0.07, dot)
    return c.to_rgba()


def write_png(path, size, rgba):
    with open(path, "wb") as f:
        f.write(png_bytes(size, size, rgba))


def write_ico(path, pngs):
    count = len(pngs)
    header = struct.pack("<HHH", 0, 1, count)
    entries = []
    offset = 6 + 16 * count
    data = b""
    for size, raw in pngs:
        w = 0 if size >= 256 else size
        entries.append(struct.pack("<BBBBHHII", w, w, 0, 0, 1, 32, len(raw), offset))
        offset += len(raw)
        data += raw
    with open(path, "wb") as f:
        f.write(header + b"".join(entries) + data)


def main():
    write_png(os.path.join(BUILD, "icon.png"), 512, make_icon(512))
    write_png(os.path.join(ASSETS, "icon.png"), 256, make_icon(256))

    ico_pngs = []
    for s in (256, 128, 64, 48, 32, 24, 16):
        ico_pngs.append((s, png_bytes(s, s, make_icon(s))))
    write_ico(os.path.join(BUILD, "icon.ico"), ico_pngs)
    write_ico(os.path.join(ASSETS, "icon.ico"), ico_pngs)

    # Иконки трея: 16px для 100% масштаба и 32px (@2x) для HiDPI.
    for name, color in (("up", "#22C55E"), ("warn", "#FBBF24"), ("down", "#F87171"), ("idle", "#64748B")):
        write_png(os.path.join(ASSETS, f"tray-{name}.png"), 16, make_icon(16, tray=True, accent_hex=color))
        write_png(os.path.join(ASSETS, f"tray-{name}@2x.png"), 32, make_icon(32, tray=True, accent_hex=color))

    # Убираем устаревшие файлы прошлых версий генератора.
    for old in ("tray-up@1x.png", "tray-warn@1x.png", "tray-down@1x.png", "tray-idle@1x.png"):
        p = os.path.join(ASSETS, old)
        if os.path.exists(p):
            os.remove(p)
    print("icons written:", BUILD, ASSETS)


if __name__ == "__main__":
    main()
