#!/usr/bin/env python3
"""生成 TailAI 六端品牌图标，并按 Windows 与 Apple 容器规范封装。"""

from __future__ import annotations

import struct
import subprocess
from io import BytesIO
from pathlib import Path

from PIL import Image


ROOT = Path(__file__).resolve().parents[1]
RSVG_CONVERT = "/usr/bin/rsvg-convert"
SUPERSAMPLE = 2048


def svg_document(*, compact: bool = False, ios: bool = False) -> str:
    """构建透明圆角版、小尺寸增强版或 iOS 满幅版的 SVG 源码。"""
    if ios:
        background = '<rect width="1024" height="1024" fill="url(#background)"/>'
        top_light = '<rect width="1024" height="1024" fill="url(#topLight)"/>'
        inner_edge = ""
        orbit_gold_width = 26
        orbit_ice_width = 22
        companion_gold_radius = 34
        companion_green_radius = 25
    else:
        top_light = ""
        frame_x = 16 if compact else 32
        frame_size = 992 if compact else 960
        frame_radius = 220 if compact else 216
        outline_width = 3
        inner_inset = 13 if compact else 11
        background = (
            f'<rect x="{frame_x}" y="{frame_x}" width="{frame_size}" '
            f'height="{frame_size}" rx="{frame_radius}" fill="url(#background)"/>'
            f'<rect x="{frame_x}" y="{frame_x}" width="{frame_size}" '
            f'height="{frame_size}" rx="{frame_radius}" fill="url(#topLight)"/>'
        )
        inner_edge = (
            f'<rect x="{frame_x + outline_width}" y="{frame_x + outline_width}" '
            f'width="{frame_size - outline_width * 2}" '
            f'height="{frame_size - outline_width * 2}" '
            f'rx="{frame_radius - outline_width}" fill="none" '
            'stroke="url(#innerEdge)" stroke-width="3"/>'
            f'<rect x="{frame_x + inner_inset}" y="{frame_x + inner_inset}" '
            f'width="{frame_size - inner_inset * 2}" '
            f'height="{frame_size - inner_inset * 2}" '
            f'rx="{frame_radius - inner_inset}" fill="none" '
            'stroke="#ffffff" stroke-opacity="0.055" stroke-width="2"/>'
        )
        orbit_gold_width = 44 if compact else 26
        orbit_ice_width = 38 if compact else 22
        companion_gold_radius = 38 if compact else 34
        companion_green_radius = 30 if compact else 25

    # 小尺寸放大主星，常规版与 iOS 版保持纤细的内凹四芒星比例。
    if compact:
        outer_star_path = (
            "M512 160 C536 396 628 488 864 512 C628 536 536 628 512 864 "
            "C488 628 396 536 160 512 C396 488 488 396 512 160 Z"
        )
        inner_star_path = (
            "M512 288 C528 428 584 484 724 512 C584 540 528 596 512 736 "
            "C496 596 440 540 300 512 C440 484 496 428 512 288 Z"
        )
        facet_path = (
            "M512 160 C488 396 396 488 160 512 "
            "C396 536 488 628 512 864 Z"
        )
    else:
        outer_star_path = (
            "M512 192 C532 404 620 492 832 512 C620 532 532 620 512 832 "
            "C492 620 404 532 192 512 C404 492 492 404 512 192 Z"
        )
        inner_star_path = (
            "M512 308 C525 434 578 487 704 512 C578 537 525 590 512 716 "
            "C499 590 446 537 320 512 C446 487 499 434 512 308 Z"
        )
        facet_path = (
            "M512 192 C492 404 404 492 192 512 "
            "C404 532 492 620 512 832 Z"
        )

    # 所有装饰均限制在底板内部，圆角外不会出现阴影或杂色。
    decorations = f"""
    <g clip-path="url(#frameClip)">
      <ellipse cx="512" cy="512" rx="362" ry="168" transform="rotate(-28 512 512)"
        fill="none" stroke="url(#goldOrbit)" stroke-width="{orbit_gold_width}"
        stroke-linecap="round" filter="url(#softGlow)"/>
      <ellipse cx="512" cy="512" rx="362" ry="168" transform="rotate(32 512 512)"
        fill="none" stroke="url(#iceOrbit)" stroke-width="{orbit_ice_width}"
        stroke-linecap="round" filter="url(#softGlow)"/>
      <ellipse cx="512" cy="512" rx="362" ry="168" transform="rotate(-28 512 512)"
        fill="none" stroke="#fff7d6" stroke-opacity="0.46" stroke-width="3"/>
      <ellipse cx="512" cy="512" rx="362" ry="168" transform="rotate(32 512 512)"
        fill="none" stroke="#e0f2fe" stroke-opacity="0.42" stroke-width="3"/>

      <ellipse cx="512" cy="512" rx="208" ry="176" fill="url(#centerGlow)"/>

      <path d="{outer_star_path}"
        fill="#9a3412" opacity="0.42" transform="translate(0 12)" filter="url(#starShadow)"/>
      <path d="{outer_star_path}"
        fill="url(#starGold)" stroke="#ffe8a3" stroke-opacity="0.7"
        stroke-width="4" stroke-linejoin="round" filter="url(#starGlow)"/>
      <path d="{facet_path}"
        fill="url(#starFacet)" opacity="0.42"/>
      <path d="{inner_star_path}"
        fill="url(#whiteCore)" opacity="0.96"/>

      <circle cx="790" cy="228" r="{companion_gold_radius + 14}"
        fill="#fde047" opacity="0.16" filter="url(#softGlow)"/>
      <circle cx="790" cy="228" r="{companion_gold_radius}"
        fill="url(#goldCompanion)" stroke="#fff7c2" stroke-opacity="0.8" stroke-width="3"/>
      <circle cx="781" cy="218" r="{companion_gold_radius * 0.25}"
        fill="#fffbeb" opacity="0.92"/>
      <circle cx="242" cy="366" r="{companion_green_radius + 14}"
        fill="#34d399" opacity="0.16" filter="url(#softGlow)"/>
      <circle cx="242" cy="366" r="{companion_green_radius}"
        fill="url(#greenCompanion)" stroke="#a7f3d0" stroke-opacity="0.76" stroke-width="3"/>
      <circle cx="234" cy="357" r="{companion_green_radius * 0.24}"
        fill="#ecfdf5" opacity="0.9"/>

      <g fill="#e0f2fe">
        <circle cx="210" cy="214" r="4" opacity="0.62"/>
        <circle cx="822" cy="624" r="4" opacity="0.52"/>
        <circle cx="706" cy="814" r="3" opacity="0.48"/>
        <circle cx="310" cy="792" r="3" opacity="0.4"/>
      </g>
      <g fill="#fef3c7">
        <circle cx="842" cy="380" r="3" opacity="0.56"/>
        <circle cx="184" cy="590" r="3" opacity="0.42"/>
      </g>
    </g>
    """

    frame_clip = (
        '<rect width="1024" height="1024"/>'
        if ios
        else f'<rect x="{16 if compact else 32}" y="{16 if compact else 32}" '
        f'width="{992 if compact else 960}" height="{992 if compact else 960}" '
        f'rx="{220 if compact else 216}"/>'
    )
    frame_outline = "" if ios else f"""
    <rect x="{16 if compact else 32}" y="{16 if compact else 32}"
      width="{992 if compact else 960}" height="{992 if compact else 960}"
      rx="{220 if compact else 216}" fill="none" stroke="url(#frameStroke)"
      stroke-width="{outline_width}"/>
    """

    return f"""<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <linearGradient id="background" x1="0" y1="0" x2="0.86" y2="1">
      <stop offset="0" stop-color="#1f2842"/>
      <stop offset="0.46" stop-color="#111626"/>
      <stop offset="1" stop-color="#080a11"/>
    </linearGradient>
    <linearGradient id="topLight" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#dbeafe" stop-opacity="0.15"/>
      <stop offset="0.38" stop-color="#dbeafe" stop-opacity="0.035"/>
      <stop offset="0.72" stop-color="#000000" stop-opacity="0"/>
      <stop offset="1" stop-color="#000000" stop-opacity="0.2"/>
    </linearGradient>
    <linearGradient id="frameStroke" x1="0" y1="0" x2="0.7" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.52"/>
      <stop offset="0.26" stop-color="#fde68a" stop-opacity="0.3"/>
      <stop offset="0.62" stop-color="#93c5fd" stop-opacity="0.16"/>
      <stop offset="1" stop-color="#fbbf24" stop-opacity="0.32"/>
    </linearGradient>
    <linearGradient id="innerEdge" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.2"/>
      <stop offset="0.48" stop-color="#ffffff" stop-opacity="0.025"/>
      <stop offset="1" stop-color="#fbbf24" stop-opacity="0.13"/>
    </linearGradient>
    <linearGradient id="goldOrbit" x1="0.1" y1="0" x2="0.9" y2="1">
      <stop offset="0" stop-color="#fde68a"/>
      <stop offset="0.34" stop-color="#f59e0b"/>
      <stop offset="0.72" stop-color="#d97706"/>
      <stop offset="1" stop-color="#fbbf24"/>
    </linearGradient>
    <linearGradient id="iceOrbit" x1="0.9" y1="0" x2="0.1" y2="1">
      <stop offset="0" stop-color="#bfdbfe"/>
      <stop offset="0.38" stop-color="#60a5fa"/>
      <stop offset="1" stop-color="#2563eb"/>
    </linearGradient>
    <radialGradient id="centerGlow">
      <stop offset="0" stop-color="#fbbf24" stop-opacity="0.24"/>
      <stop offset="0.48" stop-color="#f59e0b" stop-opacity="0.1"/>
      <stop offset="1" stop-color="#f59e0b" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="starGold" x1="0.12" y1="0.08" x2="0.86" y2="0.94">
      <stop offset="0" stop-color="#fef08a"/>
      <stop offset="0.3" stop-color="#fde047"/>
      <stop offset="0.58" stop-color="#fbbf24"/>
      <stop offset="0.84" stop-color="#f59e0b"/>
      <stop offset="1" stop-color="#ea580c"/>
    </linearGradient>
    <linearGradient id="starFacet" x1="0" y1="0" x2="1" y2="0.8">
      <stop offset="0" stop-color="#fff7d6" stop-opacity="0.68"/>
      <stop offset="0.46" stop-color="#fef3c7" stop-opacity="0.12"/>
      <stop offset="1" stop-color="#c2410c" stop-opacity="0.4"/>
    </linearGradient>
    <linearGradient id="starCore" x1="0" y1="0" x2="0.9" y2="1">
      <stop offset="0" stop-color="#fffbeb"/>
      <stop offset="0.42" stop-color="#fef08a"/>
      <stop offset="1" stop-color="#fbbf24"/>
    </linearGradient>
    <radialGradient id="whiteCore">
      <stop offset="0" stop-color="#ffffff"/>
      <stop offset="0.52" stop-color="#fffbeb"/>
      <stop offset="1" stop-color="#fef3c7" stop-opacity="0.78"/>
    </radialGradient>
    <radialGradient id="goldCompanion" cx="0.35" cy="0.28" r="0.78">
      <stop offset="0" stop-color="#fffbeb"/>
      <stop offset="0.36" stop-color="#fde047"/>
      <stop offset="1" stop-color="#f59e0b"/>
    </radialGradient>
    <radialGradient id="greenCompanion" cx="0.34" cy="0.26" r="0.8">
      <stop offset="0" stop-color="#d1fae5"/>
      <stop offset="0.4" stop-color="#34d399"/>
      <stop offset="1" stop-color="#059669"/>
    </radialGradient>
    <clipPath id="frameClip">{frame_clip}</clipPath>
    <filter id="softGlow" x="-60%" y="-60%" width="220%" height="220%">
      <feGaussianBlur stdDeviation="10"/>
    </filter>
    <filter id="starGlow" x="-30%" y="-30%" width="160%" height="160%">
      <feGaussianBlur in="SourceAlpha" stdDeviation="9" result="blur"/>
      <feFlood flood-color="#fbbf24" flood-opacity="0.34" result="color"/>
      <feComposite in="color" in2="blur" operator="in" result="glow"/>
      <feMerge><feMergeNode in="glow"/><feMergeNode in="SourceGraphic"/></feMerge>
    </filter>
    <filter id="starShadow" x="-30%" y="-30%" width="160%" height="160%">
      <feGaussianBlur stdDeviation="13"/>
    </filter>
  </defs>
  {background}
  {top_light}
  {inner_edge}
  {decorations}
  {frame_outline}
</svg>
"""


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
    """生成三套母版及全部桌面、移动端图标产物。"""
    regular_svg = svg_document()
    compact_svg = svg_document(compact=True)
    ios_svg = svg_document(ios=True)

    # 常规版用于桌面与移动端，紧凑版用于 Windows 最小帧。
    regular_sizes = (48, 64, 72, 96, 128, 144, 256, 512, 1024)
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

    # iOS 满幅不透明母版仅用于 App Store 图标，macOS 继续使用透明圆角版。
    ios_image = render(ios_svg, 1024, "RGB")
    write_asset("mobile-ios/Assets.xcassets/AppIcon.appiconset/Icon-1024.png", png_bytes(ios_image))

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


if __name__ == "__main__":
    main()
