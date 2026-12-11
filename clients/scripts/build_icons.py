#!/usr/bin/env python3
"""生成 CrewDeck 六端与 Web 品牌图标（M4 极简小精灵指挥甲板），并按 Windows 与 Apple 容器规范封装。"""

from __future__ import annotations

import struct
import subprocess
from io import BytesIO
from pathlib import Path

from PIL import Image


ROOT = Path(__file__).resolve().parents[1]
RSVG_CONVERT = "/usr/bin/rsvg-convert"
SUPERSAMPLE = 2048


def svg_document(*, compact: bool = False, ios: bool = False, web_full: bool = False) -> str:
    """构建常规圆角版、小尺寸增强版、iOS 满幅不透明版或 Web 满幅圆角版的 M4 SVG 源码。"""
    if ios:
        frame_clip = '<rect width="1024" height="1024"/>'
        bg_rect = '<rect width="1024" height="1024" fill="url(#bg)"/>'
        spot_rect = '<rect width="1024" height="1024" fill="url(#bgSpot)"/>'
        rim_markup = ""
        scene_transform = ""
    elif web_full:
        frame_clip = '<rect x="0" y="0" width="1024" height="1024" rx="228"/>'
        bg_rect = '<rect x="0" y="0" width="1024" height="1024" rx="228" fill="url(#bg)"/>'
        spot_rect = '<rect x="0" y="0" width="1024" height="1024" rx="228" fill="url(#bgSpot)"/>'
        rim_markup = '<rect x="3" y="3" width="1018" height="1018" rx="225" fill="none" stroke="url(#rim)" stroke-width="5"/>'
        scene_transform = ""
    else:
        fx = 16 if compact else 32
        fw = 992 if compact else 960
        fr = 220 if compact else 216
        frame_clip = f'<rect x="{fx}" y="{fx}" width="{fw}" height="{fw}" rx="{fr}"/>'
        bg_rect = f'<rect x="{fx}" y="{fx}" width="{fw}" height="{fw}" rx="{fr}" fill="url(#bg)"/>'
        spot_rect = f'<rect x="{fx}" y="{fx}" width="{fw}" height="{fw}" rx="{fr}" fill="url(#bgSpot)"/>'
        rim_markup = (
            f'<rect x="{fx + 2}" y="{fx + 2}" width="{fw - 4}" height="{fw - 4}" rx="{fr - 2}" '
            f'fill="none" stroke="url(#rim)" stroke-width="{5 if compact else 4}"/>'
        )
        scene_transform = (
            ' transform="translate(512 520) scale(1.07) translate(-512 -520)"'
            if compact
            else ""
        )

    # 小尺寸增强版整体放大场景并加粗眼灯，常规版保持纤细比例。
    lew = 34 if compact else 30
    leh = 64 if compact else 58
    ler = 17 if compact else 15
    sew = 24 if compact else 20
    seh = 48 if compact else 42
    ser = 12 if compact else 10
    ssw = 13 if compact else 10

    return f'''<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <linearGradient id="bg" x1="0.5" y1="0" x2="0.5" y2="1">
      <stop offset="0" stop-color="#172434"/>
      <stop offset="0.52" stop-color="#0E1521"/>
      <stop offset="1" stop-color="#080C14"/>
    </linearGradient>
    <radialGradient id="bgSpot" cx="50%" cy="34%" r="60%">
      <stop offset="0" stop-color="#2B4664" stop-opacity="0.6"/>
      <stop offset="0.55" stop-color="#152336" stop-opacity="0.22"/>
      <stop offset="1" stop-color="#080C14" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="rim" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#D8ECFF" stop-opacity="0.24"/>
      <stop offset="0.38" stop-color="#9BC2E6" stop-opacity="0.06"/>
      <stop offset="1" stop-color="#000000" stop-opacity="0.36"/>
    </linearGradient>
    <linearGradient id="leftBody" x1="0.3" y1="0.04" x2="0.72" y2="0.96">
      <stop offset="0" stop-color="#6B9CD4"/>
      <stop offset="0.34" stop-color="#4877B1"/>
      <stop offset="0.74" stop-color="#315587"/>
      <stop offset="1" stop-color="#223D66"/>
    </linearGradient>
    <linearGradient id="leftEdge" x1="0.1" y1="0.1" x2="0.9" y2="0.85">
      <stop offset="0" stop-color="#B0D4FF" stop-opacity="0.52"/>
      <stop offset="0.45" stop-color="#6FA6E2" stop-opacity="0.12"/>
      <stop offset="1" stop-color="#223D66" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="rightBody" x1="0.7" y1="0.04" x2="0.28" y2="0.96">
      <stop offset="0" stop-color="#5EC8B5"/>
      <stop offset="0.34" stop-color="#39A192"/>
      <stop offset="0.74" stop-color="#26766E"/>
      <stop offset="1" stop-color="#1A5450"/>
    </linearGradient>
    <linearGradient id="rightEdge" x1="0.9" y1="0.1" x2="0.1" y2="0.85">
      <stop offset="0" stop-color="#B6FFF0" stop-opacity="0.48"/>
      <stop offset="0.45" stop-color="#63D0BE" stop-opacity="0.12"/>
      <stop offset="1" stop-color="#1A5450" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="leadBody" x1="0.5" y1="0.02" x2="0.5" y2="0.98">
      <stop offset="0" stop-color="#FFFFFF"/>
      <stop offset="0.28" stop-color="#F6F9FC"/>
      <stop offset="0.68" stop-color="#E1E8F2"/>
      <stop offset="1" stop-color="#CBD6E4"/>
    </linearGradient>
    <linearGradient id="leadShadeL" x1="0" y1="0.5" x2="1" y2="0.5">
      <stop offset="0" stop-color="#A8B8CE" stop-opacity="0.58"/>
      <stop offset="0.48" stop-color="#CFD9E7" stop-opacity="0.22"/>
      <stop offset="1" stop-color="#FFFFFF" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="leadShadeR" x1="1" y1="0.5" x2="0" y2="0.5">
      <stop offset="0" stop-color="#A8B8CE" stop-opacity="0.58"/>
      <stop offset="0.48" stop-color="#CFD9E7" stop-opacity="0.22"/>
      <stop offset="1" stop-color="#FFFFFF" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="leadCrease" x1="0.5" y1="0" x2="0.5" y2="1">
      <stop offset="0" stop-color="#BCC9DB" stop-opacity="0"/>
      <stop offset="0.55" stop-color="#B0BFD3" stop-opacity="0.46"/>
      <stop offset="1" stop-color="#96A8BF" stop-opacity="0.58"/>
    </linearGradient>
    <radialGradient id="visorFill" cx="50%" cy="62%" r="64%">
      <stop offset="0" stop-color="#132438"/>
      <stop offset="0.58" stop-color="#0A121D"/>
      <stop offset="1" stop-color="#070C14"/>
    </radialGradient>
    <linearGradient id="visorRim" x1="0.5" y1="0" x2="0.5" y2="1">
      <stop offset="0" stop-color="#3E546E" stop-opacity="0.72"/>
      <stop offset="0.5" stop-color="#172434" stop-opacity="0.45"/>
      <stop offset="1" stop-color="#89B9E0" stop-opacity="0.55"/>
    </linearGradient>
    <linearGradient id="eyeCyan" x1="0.5" y1="0" x2="0.5" y2="1">
      <stop offset="0" stop-color="#EEFAFF"/>
      <stop offset="0.52" stop-color="#9CE4FF"/>
      <stop offset="1" stop-color="#58C4FF"/>
    </linearGradient>
    <linearGradient id="eyeMint" x1="0.5" y1="0" x2="0.5" y2="1">
      <stop offset="0" stop-color="#F2FFFC"/>
      <stop offset="0.52" stop-color="#9EFCE8"/>
      <stop offset="1" stop-color="#59E7CA"/>
    </linearGradient>
    <linearGradient id="deckSilver" x1="0" y1="0.5" x2="1" y2="0.5">
      <stop offset="0" stop-color="#48637E" stop-opacity="0"/>
      <stop offset="0.16" stop-color="#6F94B4" stop-opacity="0.68"/>
      <stop offset="0.38" stop-color="#BBDDF5" stop-opacity="0.92"/>
      <stop offset="0.5" stop-color="#F6FBFF" stop-opacity="1"/>
      <stop offset="0.62" stop-color="#BBDDF5" stop-opacity="0.92"/>
      <stop offset="0.84" stop-color="#6F94B4" stop-opacity="0.68"/>
      <stop offset="1" stop-color="#48637E" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="deckDarkPlate" x1="0" y1="0.5" x2="1" y2="0.5">
      <stop offset="0" stop-color="#0E1520" stop-opacity="0"/>
      <stop offset="0.18" stop-color="#1B283A" stop-opacity="0.95"/>
      <stop offset="0.5" stop-color="#273A52" stop-opacity="0.98"/>
      <stop offset="0.82" stop-color="#1B283A" stop-opacity="0.95"/>
      <stop offset="1" stop-color="#0E1520" stop-opacity="0"/>
    </linearGradient>
    <radialGradient id="deckUnderGlow" cx="50%" cy="74%" r="36%">
      <stop offset="0" stop-color="#76BEEF" stop-opacity="0.24"/>
      <stop offset="0.58" stop-color="#233B57" stop-opacity="0.08"/>
      <stop offset="1" stop-color="#080C14" stop-opacity="0"/>
    </radialGradient>
    <filter id="eyeGlow" x="-65%" y="-65%" width="230%" height="230%">
      <feGaussianBlur stdDeviation="10" result="b"/>
      <feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
    </filter>
    <filter id="softBlur" x="-40%" y="-40%" width="180%" height="180%">
      <feGaussianBlur stdDeviation="14"/>
    </filter>
    <clipPath id="frameClip">{frame_clip}</clipPath>
    <clipPath id="aboveDeckClip">
      <path d="M 0 0 H 1024 V 756 Q 512 612 0 756 Z"/>
    </clipPath>
  </defs>
  {bg_rect}
  {spot_rect}
  <g clip-path="url(#frameClip)">
    <g{scene_transform}>
      <ellipse cx="512" cy="762" rx="345" ry="82" fill="url(#deckUnderGlow)"/>
      <g clip-path="url(#aboveDeckClip)">
        <g id="agent-left">
          <path d="M 284 352 C 218 352, 178 398, 178 462 C 178 518, 168 576, 152 628 C 144 654, 156 676, 178 688 C 190 695, 198 712, 206 734 L 378 734 L 378 438 C 374 384, 338 352, 284 352 Z" fill="url(#leftBody)"/>
          <path d="M 284 356 C 224 356, 186 398, 185 462 C 184 514, 174 568, 160 620 C 176 582, 190 532, 196 470 C 202 412, 234 374, 286 370 C 320 368, 346 380, 360 404 C 344 370, 318 356, 284 356 Z" fill="url(#leftEdge)"/>
          <path d="M 218 536 C 210 598, 200 656, 184 716 L 222 722 C 228 666, 232 606, 234 544 Z" fill="#1D365C" opacity="0.34"/>
          <path d="M 214 446 C 214 422, 238 412, 282 412 C 326 412, 350 422, 350 446 L 348 492 C 346 520, 322 534, 282 534 C 242 534, 218 520, 216 492 Z" fill="url(#visorFill)" stroke="url(#visorRim)" stroke-width="4.5"/>
          <g filter="url(#eyeGlow)">
            <rect x="{250 - sew // 2}" y="{472 - seh // 2}" width="{sew}" height="{seh}" rx="{ser}" fill="url(#eyeCyan)"/>
            <rect x="{314 - sew // 2}" y="{472 - seh // 2}" width="{sew}" height="{seh}" rx="{ser}" fill="url(#eyeCyan)"/>
          </g>
        </g>
        <g id="agent-right">
          <path d="M 740 352 C 806 352, 846 398, 846 462 C 846 518, 856 576, 872 628 C 880 654, 868 676, 846 688 C 834 695, 826 712, 818 734 L 646 734 L 646 438 C 650 384, 686 352, 740 352 Z" fill="url(#rightBody)"/>
          <path d="M 740 356 C 800 356, 838 398, 839 462 C 840 514, 850 568, 864 620 C 848 582, 834 532, 828 470 C 822 412, 790 374, 738 370 C 704 368, 678 380, 664 404 C 680 370, 706 356, 740 356 Z" fill="url(#rightEdge)"/>
          <path d="M 806 536 C 814 598, 824 656, 840 716 L 802 722 C 796 666, 792 606, 790 544 Z" fill="#144542" opacity="0.34"/>
          <path d="M 674 446 C 674 422, 698 412, 742 412 C 786 412, 810 422, 810 446 L 808 492 C 806 520, 782 534, 742 534 C 702 534, 678 520, 676 492 Z" fill="url(#visorFill)" stroke="url(#visorRim)" stroke-width="4.5"/>
          <g filter="url(#eyeGlow)">
            <rect x="{710 - sew // 2}" y="{472 - seh // 2}" width="{sew}" height="{seh}" rx="{ser}" fill="url(#eyeMint)"/>
            <rect x="{774 - sew // 2}" y="{472 - seh // 2}" width="{sew}" height="{seh}" rx="{ser}" fill="url(#eyeMint)"/>
          </g>
        </g>
        <path d="M 512 280 C 406 280, 354 344, 348 446 C 342 534, 328 614, 310 704 L 714 704 C 696 614, 682 534, 676 446 C 670 344, 618 280, 512 280 Z" fill="#040811" opacity="0.56" filter="url(#softBlur)"/>
        <g id="agent-lead">
          <path d="M 512 276 C 414 276, 360 338, 354 434 C 348 526, 332 612, 314 702 L 710 702 C 692 612, 676 526, 670 434 C 664 338, 610 276, 512 276 Z" fill="url(#leadBody)"/>
          <path d="M 354 434 C 348 526, 332 612, 314 702 L 386 702 C 388 628, 390 554, 392 486 C 392 430, 382 396, 354 434 Z" fill="url(#leadShadeL)"/>
          <path d="M 670 434 C 676 526, 692 612, 710 702 L 638 702 C 636 628, 634 554, 632 486 C 632 430, 642 396, 670 434 Z" fill="url(#leadShadeR)"/>
          <path d="M 398 532 C 394 592, 388 648, 380 702 L 410 702 C 412 648, 412 592, 410 538 Z" fill="url(#leadCrease)"/>
          <path d="M 626 532 C 630 592, 636 648, 644 702 L 614 702 C 612 648, 612 592, 614 538 Z" fill="url(#leadCrease)"/>
          <path d="M 512 282 C 434 282, 382 324, 370 390 C 396 340, 444 312, 512 312 C 580 312, 628 340, 654 390 C 642 324, 590 282, 512 282 Z" fill="#FFFFFF" opacity="0.92"/>
          <path d="M 384 422 C 384 374, 426 356, 512 356 C 598 356, 640 374, 640 422 L 636 474 C 632 518, 592 540, 512 540 C 432 540, 392 518, 388 474 Z" fill="#9FB0C6" opacity="0.45" transform="translate(0, 6)" filter="url(#softBlur)"/>
          <path d="M 386 418 C 386 372, 428 356, 512 356 C 596 356, 638 372, 638 418 L 634 470 C 630 512, 590 532, 512 532 C 434 532, 394 512, 390 470 Z" fill="url(#visorFill)" stroke="#C2D0E2" stroke-opacity="0.6" stroke-width="5"/>
          <path d="M 392 420 C 392 378, 432 362, 512 362 C 592 362, 632 378, 632 420 L 628 468 C 624 506, 586 526, 512 526 C 438 526, 400 506, 396 468 Z" fill="none" stroke="url(#visorRim)" stroke-width="3"/>
          <g filter="url(#eyeGlow)">
            <rect x="{448 - lew // 2}" y="{438 - leh // 2}" width="{lew}" height="{leh}" rx="{ler}" fill="url(#eyeCyan)"/>
            <rect x="{576 - lew // 2}" y="{438 - leh // 2}" width="{lew}" height="{leh}" rx="{ler}" fill="url(#eyeCyan)"/>
            <path d="M 484 484 Q 512 503 540 484" fill="none" stroke="url(#eyeCyan)" stroke-width="{ssw}" stroke-linecap="round"/>
          </g>
        </g>
      </g>
      <g id="deck-arc">
        <path d="M 148 758 Q 512 618 876 758 Q 512 694 148 758 Z" fill="url(#deckDarkPlate)"/>
        <path d="M 152 756 Q 512 640 872 756" fill="none" stroke="url(#deckSilver)" stroke-width="{20 if compact else 18}" stroke-linecap="round"/>
        <path d="M 310 709 Q 512 670 714 709" fill="none" stroke="#FFFFFF" stroke-opacity="0.88" stroke-width="6" stroke-linecap="round"/>
        <path d="M 178 768 Q 512 686 846 768" fill="none" stroke="url(#deckSilver)" stroke-width="4" stroke-opacity="0.4" stroke-linecap="round"/>
      </g>
    </g>
  </g>
  {rim_markup}
</svg>'''


def render(svg: str, size: int, mode: str = "RGBA") -> Image.Image:
    """以 2048 像素超采样渲染，再用 Lanczos 缩放到目标尺寸。"""
    result = subprocess.run(
        [RSVG_CONVERT, "-w", str(SUPERSAMPLE), "-h", str(SUPERSAMPLE)],
        input=svg.encode("utf-8"),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=True,
        timeout=60,
    )
    with Image.open(BytesIO(result.stdout)) as source:
        image = source.convert("RGBA").resize((size, size), Image.Resampling.LANCZOS)
    return image.convert(mode)


def png_bytes(image: Image.Image) -> bytes:
    """输出无调色板的标准 PNG，保留透明度与颜色精度。"""
    buffer = BytesIO()
    image.save(buffer, format="PNG", optimize=True)
    return buffer.getvalue()


def dib_bytes(image: Image.Image) -> bytes:
    """编码 32 位 BGRA DIB、XOR 像素及按 4 字节对齐的 1 位 AND 掩码。"""
    rgba = image.convert("RGBA")
    width, height = rgba.size
    header = struct.pack(
        "<IIIHHIIIIII",
        40,
        width,
        height * 2,
        1,
        32,
        0,
        width * height * 4 + (((width + 31) // 32) * 4) * height,
        0,
        0,
        0,
        0,
    )
    pixels = bytearray()
    for y in range(height - 1, -1, -1):
        for x in range(width):
            red, green, blue, alpha = rgba.getpixel((x, y))
            pixels.extend((blue, green, red, alpha))

    mask_stride = ((width + 31) // 32) * 4
    mask = bytearray()
    for y in range(height - 1, -1, -1):
        row = bytearray(mask_stride)
        for x in range(width):
            if rgba.getpixel((x, y))[3] == 0:
                row[x // 8] |= 0x80 >> (x % 8)
        mask.extend(row)
    return header + bytes(pixels) + bytes(mask)


def ico_bytes(images: dict[int, Image.Image]) -> bytes:
    """封装六帧 ICO：小尺寸使用 DIB，256 像素帧使用标准 RGBA PNG。"""
    sizes = (16, 24, 32, 48, 64, 256)
    payloads = {}
    for size in sizes:
        payloads[size] = (
            png_bytes(images[size]) if size == 256 else dib_bytes(images[size])
        )

    offset = 6 + 16 * len(sizes)
    directory = bytearray()
    for size in sizes:
        payload = payloads[size]
        directory.extend(
            struct.pack(
                "<BBBBHHII",
                0 if size == 256 else size,
                0 if size == 256 else size,
                0,
                0,
                1,
                32,
                len(payload),
                offset,
            )
        )
        offset += len(payload)
    return (
        struct.pack("<HHH", 0, 1, len(sizes))
        + bytes(directory)
        + b"".join(payloads[size] for size in sizes)
    )


def icns_bytes(images: dict[int, Image.Image]) -> bytes:
    """封装 Apple ICNS 容器，各 chunk 长度包含类型与长度字段。"""
    chunk_types = (
        (32, b"ic11"),
        (64, b"ic12"),
        (128, b"ic07"),
        (256, b"ic08"),
        (512, b"ic09"),
        (1024, b"ic10"),
    )
    chunks = bytearray()
    for size, chunk_type in chunk_types:
        payload = png_bytes(images[size])
        chunks.extend(chunk_type)
        chunks.extend(struct.pack(">I", len(payload) + 8))
        chunks.extend(payload)
    return b"icns" + struct.pack(">I", len(chunks) + 8) + bytes(chunks)


def write_asset(relative_path: str, data: bytes) -> None:
    """仅写入仓库白名单内的图标目标路径。"""
    destination = ROOT / relative_path
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_bytes(data)


def main() -> None:
    """生成四套母版及全部桌面、移动端与 Web 图标产物。"""
    regular_svg = svg_document()
    compact_svg = svg_document(compact=True)
    ios_svg = svg_document(ios=True)
    web_svg = svg_document(web_full=True)

    # 常规版用于桌面与移动端，紧凑版用于 Windows 最小帧。
    regular_sizes = (48, 64, 72, 96, 128, 144, 192, 256, 512, 1024)
    compact_sizes = (16, 24, 32)
    regular_images = {size: render(regular_svg, size) for size in regular_sizes}
    compact_images = {size: render(compact_svg, size) for size in compact_sizes}
    ico_images = {size: regular_images[size] for size in (48, 64, 256)}
    ico_images.update(compact_images)

    desktop_pngs = {
        "desktop/src-tauri/icons/32x32.png": compact_images[32],
        "desktop/src-tauri/icons/128x128.png": regular_images[128],
        "desktop/src-tauri/icons/128x128@2x.png": regular_images[256],
        "desktop/src-tauri/icons/icon.png": regular_images[512],
    }
    android_pngs = {
        "mobile-android/app/src/main/res/mipmap-mdpi/ic_launcher.png": regular_images[48],
        "mobile-android/app/src/main/res/mipmap-hdpi/ic_launcher.png": regular_images[72],
        "mobile-android/app/src/main/res/mipmap-xhdpi/ic_launcher.png": regular_images[96],
        "mobile-android/app/src/main/res/mipmap-xxhdpi/ic_launcher.png": regular_images[144],
        "mobile-harmony/AppScope/resources/base/media/app_icon.png": regular_images[512],
        "mobile-harmony/entry/src/main/resources/base/media/icon.png": regular_images[512],
    }
    for relative_path, image in desktop_pngs.items():
        write_asset(relative_path, png_bytes(image))
    for relative_path, image in android_pngs.items():
        write_asset(relative_path, png_bytes(image))

    # iOS 满幅不透明母版用于 App Store 图标、鸿蒙启动图标与 Apple 触屏图标。
    ios_image = render(ios_svg, 1024, "RGB")
    write_asset("mobile-ios/Assets.xcassets/AppIcon.appiconset/Icon-1024.png", png_bytes(ios_image))
    start_image = render(ios_svg, 180, "RGB")
    write_asset("mobile-harmony/entry/src/main/resources/base/media/startIcon.png", png_bytes(start_image))
    apple_touch_image = render(ios_svg, 180, "RGB")
    write_asset("../static/apple-touch-icon.png", png_bytes(apple_touch_image))

    # Web/PWA 图标写入仓库根目录 static/：SVG 为 UTF-8 文本，PNG 由常规母版缩放。
    write_asset("../static/icon.svg", web_svg.encode("utf-8"))
    write_asset("../static/icon-512.png", png_bytes(regular_images[512]))
    write_asset("../static/icon-192.png", png_bytes(regular_images[192]))

    icns_images = {
        32: compact_images[32],
        **{size: regular_images[size] for size in (64, 128, 256, 512, 1024)},
    }
    write_asset("desktop/src-tauri/icons/icon.ico", ico_bytes(ico_images))
    write_asset("desktop/src-tauri/icons/icon.icns", icns_bytes(icns_images))

    for relative_path in (*desktop_pngs, *android_pngs):
        image = desktop_pngs[relative_path] if relative_path in desktop_pngs else android_pngs[relative_path]
        print(f"{relative_path}: {image.width}x{image.height} {image.mode}")
    print("desktop/src-tauri/icons/icon.ico: 6 帧（5 × DIB + 1 × PNG）")
    print("desktop/src-tauri/icons/icon.icns: 6 个 PNG chunk")
    print("mobile-ios/Assets.xcassets/AppIcon.appiconset/Icon-1024.png: 1024x1024 RGB")
    print("mobile-harmony/entry/src/main/resources/base/media/startIcon.png: 180x180 RGB")
    print("../static/icon.svg: Web 满幅圆角 SVG（UTF-8 文本）")
    print("../static/icon-512.png: 512x512 RGBA")
    print("../static/icon-192.png: 192x192 RGBA")
    print("../static/apple-touch-icon.png: 180x180 RGB")


if __name__ == "__main__":
    main()
