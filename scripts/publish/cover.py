# -*- coding: utf-8 -*-
"""
头条稿封面生成器（纯标题版式）：深色底、白色粗体标题（最多三行）、左下角品牌名，无栏目无日期。
只用 Pillow，不依赖其它包。

用法：
  python cover.py --title "标题" --out 封面.png [--brand 莫说科技] [--width 1080 --height 566]
"""
import argparse
import os
import sys

from PIL import Image, ImageDraw, ImageFont

FONT_CANDIDATES_BOLD = [
    r"C:\Windows\Fonts\msyhbd.ttc", r"C:\Windows\Fonts\msyh.ttf",
    r"C:\Windows\Fonts\simhei.ttf", r"C:\Windows\Fonts\Dengb.ttf",
    "/System/Library/Fonts/PingFang.ttc", "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
]
BREAK_CHARS = "，。：；？！、,.:;?! "


def load_font(size):
    for p in FONT_CANDIDATES_BOLD:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size)
            except OSError:
                continue
    return ImageFont.load_default()


def split_title(title, max_chars):
    """先按标点切成短片段，再贪心合并成若干行，每行不超过 max_chars；压不进 3 行就硬切。"""
    segs, buf = [], ""
    for ch in title:
        buf += ch
        if ch in BREAK_CHARS and len(buf) >= max_chars // 2:
            segs.append(buf)
            buf = ""
    if buf:
        segs.append(buf)
    lines, cur = [], ""
    for s in segs:
        if not cur or len(cur) + len(s) <= max_chars:
            cur += s
        else:
            lines.append(cur)
            cur = s
    if cur:
        lines.append(cur)
    out = []
    for ln in lines:
        while len(ln) > max_chars:
            out.append(ln[:max_chars])
            ln = ln[max_chars:]
        if ln:
            out.append(ln)
    return out


def text_size(draw, text, font):
    box = draw.textbbox((0, 0), text, font=font)
    return box[2] - box[0], box[3] - box[1]


def render(title, out, brand="莫说科技", width=1080, height=566):
    img = Image.new("RGB", (width, height), (11, 23, 48))
    px = img.load()
    top, bottom = (9, 20, 42), (21, 58, 98)
    for y in range(height):
        t = y / max(1, height - 1)
        c = tuple(int(top[i] + (bottom[i] - top[i]) * t) for i in range(3))
        for x in range(width):
            px[x, y] = c
    draw = ImageDraw.Draw(img)
    accent = (240, 65, 66)
    bar = max(8, width // 135)
    draw.rectangle([0, 0, bar, height], fill=accent)
    margin_l = int(width * 0.085)
    margin_r = int(width * 0.07)
    usable = width - margin_l - margin_r
    font = None
    lines = []
    for size in range(int(height * 0.17), int(height * 0.08), -2):
        font = load_font(size)
        probe = "莫" * 40
        cw, _ = text_size(draw, probe, font)
        max_chars = max(4, int(usable // max(1, cw / 40)))
        candidate = split_title(title, max_chars)
        if len(candidate) <= 3:
            widest = max(text_size(draw, ln, font)[0] for ln in candidate)
            if widest <= usable:
                lines = candidate
                break
    if not lines:
        font = load_font(int(height * 0.08))
        lines = split_title(title, 12)[:3]
    line_h = int(font.size * 1.32)
    total_h = line_h * len(lines)
    brand_font = load_font(max(20, int(height * 0.062)))
    bw, bh = text_size(draw, brand, brand_font)
    top_y = max(int(height * 0.1), (height - total_h - bh - int(height * 0.06)) // 2)
    y = top_y
    for ln in lines:
        draw.text((margin_l + 3, y + 3), ln, font=font, fill=(0, 0, 0))
        draw.text((margin_l, y), ln, font=font, fill=(255, 255, 255))
        y += line_h
    by = height - bh - int(height * 0.09)
    draw.rectangle([margin_l, by + int(bh * 0.18), margin_l + max(6, width // 270), by + bh], fill=accent)
    draw.text((margin_l + int(width * 0.02), by), brand, font=brand_font, fill=(214, 226, 243))
    img.save(out, "PNG")
    return out


def main():
    ap = argparse.ArgumentParser(description="头条稿封面生成器（纯标题版式）")
    ap.add_argument("--title", required=True, help="封面标题")
    ap.add_argument("--out", required=True, help="输出 PNG 路径")
    ap.add_argument("--brand", default="莫说科技", help="左下角品牌名")
    ap.add_argument("--width", type=int, default=1080)
    ap.add_argument("--height", type=int, default=566)
    a = ap.parse_args()
    out = render(a.title.strip(), a.out, a.brand, a.width, a.height)
    sys.stdout.buffer.write((out + "\n").encode("utf-8"))


if __name__ == "__main__":
    main()
