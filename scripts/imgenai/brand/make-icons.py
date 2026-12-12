"""生成 imgenai Code 正式应用图标：官网 imgenai.net 蓝靛青渐变交织丝带环，放在浅色圆角方形底板上。

输出到本目录：
- icon-macos.png（1024，按 macOS 图标网格四周留 100px 边距 + 柔和投影）
- icon.png（512，满幅，兼作 macOS 菜单栏模板图标来源）
- icon.ico（Windows 多尺寸 ICO，256 排第一个，见 tests/app_icon.rs）
- app-logo.png（300，管理器界面左下角与「关于」页 logo）

用法：/opt/anaconda3/bin/python make-icons.py
"""
import io
import os
import struct
import tempfile

from PIL import Image
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))

LOGO_MARK = """
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" fill="none" style="width:100%;height:100%;display:block;">
  <defs>
    <linearGradient id="g" x1="72" y1="64" x2="440" y2="448" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#4F46E5"/>
      <stop offset="48%" stop-color="#3B82F6"/>
      <stop offset="100%" stop-color="#0EA5E9"/>
    </linearGradient>
    <mask id="m">
      <rect width="512" height="512" fill="white"/>
      <path d="M 211.25 149.83 L 240.21 133.12 A 54 54 0 0 1 274.08 126.32 L 395.93 141.95 A 54 54 0 0 1 443.06 195.51 L 443.06 237.85" stroke="black" stroke-width="64"/>
      <path d="M 370.32 270.33 L 370.32 303.77 A 54 54 0 0 1 359.26 336.5 L 284.8 434.21 A 54 54 0 0 1 214.85 448.24 L 178.18 427.07" stroke="black" stroke-width="64"/>
      <path d="M 186.43 347.83 L 157.47 331.12 A 54 54 0 0 1 134.65 305.18 L 87.27 191.84 A 54 54 0 0 1 110.09 124.24 L 146.75 103.07" stroke="black" stroke-width="64"/>
    </mask>
  </defs>
  <path d="M 214.85 63.76 A 54 54 0 0 1 284.8 77.79 L 359.26 175.5 A 54 54 0 0 1 370.32 208.23 L 370.32 303.77 A 54 54 0 0 1 359.26 336.5 L 284.8 434.21 A 54 54 0 0 1 214.85 448.24 L 110.09 387.76 A 54 54 0 0 1 87.27 320.16 L 134.65 206.82 A 54 54 0 0 1 157.47 180.88 L 240.21 133.12 A 54 54 0 0 1 274.08 126.32 L 395.93 141.95 A 54 54 0 0 1 443.06 195.51 L 443.06 316.49 A 54 54 0 0 1 395.93 370.05 L 274.08 385.68 A 54 54 0 0 1 240.21 378.88 L 157.47 331.12 A 54 54 0 0 1 134.65 305.18 L 87.27 191.84 A 54 54 0 0 1 110.09 124.24 Z" stroke="url(#g)" stroke-width="38" mask="url(#m)"/>
  <path d="M 186.43 164.17 L 240.21 133.12 A 54 54 0 0 1 274.08 126.32 L 395.93 141.95 A 54 54 0 0 1 443.06 195.51 L 443.06 274.15" stroke="url(#g)" stroke-width="38"/>
  <path d="M 370.32 241.67 L 370.32 303.77 A 54 54 0 0 1 359.26 336.5 L 284.8 434.21 A 54 54 0 0 1 214.85 448.24 L 146.75 408.93" stroke="url(#g)" stroke-width="38"/>
  <path d="M 211.25 362.17 L 157.47 331.12 A 54 54 0 0 1 134.65 305.18 L 87.27 191.84 A 54 54 0 0 1 110.09 124.24 L 178.18 84.93" stroke="url(#g)" stroke-width="38"/>
</svg>
"""


def build_html():
    return f"""<!doctype html>
<html>
<head><meta charset="utf-8" />
<style>
  * {{ box-sizing: border-box; margin: 0; padding: 0; }}
  html, body {{ background: transparent; }}
  #macos {{
    width: 1024px; height: 1024px;
    padding: 100px;
    background: transparent;
    display: flex; align-items: center; justify-content: center;
  }}
  #macos .plate {{
    width: 824px; height: 824px;
    border-radius: 185px;
    background: linear-gradient(180deg, #FFFFFF 0%, #F4F8FF 100%);
    box-shadow: 0 24px 48px rgba(15, 23, 42, 0.18), inset 0 0 0 3px rgba(37, 99, 235, 0.08);
    display: flex; align-items: center; justify-content: center;
    padding: 96px;
  }}
  #full {{
    width: 1024px; height: 1024px;
    border-radius: 225px;
    background: linear-gradient(180deg, #FFFFFF 0%, #F4F8FF 100%);
    box-shadow: inset 0 0 0 4px rgba(37, 99, 235, 0.08);
    display: flex; align-items: center; justify-content: center;
    padding: 108px;
  }}
</style>
</head>
<body>
  <div id="macos"><div class="plate">{LOGO_MARK}</div></div>
  <div id="full">{LOGO_MARK}</div>
</body>
</html>"""


def write_ico(path, image):
    """多尺寸 ICO，每个条目内嵌 PNG；最大的 256 放第一个。"""
    sizes = [256, 128, 64, 48, 32, 16]
    blobs = []
    for edge in sizes:
        buffer = io.BytesIO()
        image.resize((edge, edge), Image.LANCZOS).save(buffer, format="PNG")
        blobs.append(buffer.getvalue())
    header = struct.pack("<HHH", 0, 1, len(sizes))
    offset = 6 + 16 * len(sizes)
    entries = b""
    for edge, blob in zip(sizes, blobs):
        entries += struct.pack(
            "<BBBBHHII",
            0 if edge == 256 else edge,
            0 if edge == 256 else edge,
            0,
            0,
            1,
            32,
            len(blob),
            offset,
        )
        offset += len(blob)
    with open(path, "wb") as handle:
        handle.write(header + entries + b"".join(blobs))


def check_tray_alpha(img512):
    """验证 macOS 菜单栏模板图标按 B - R 抠图的实心与镂空点位。"""
    px = img512.convert("RGBA").load()
    w, h = img512.size

    def alpha_at(fx, fy):
        r, g, b, a = px[int(fx * w), int(fy * h)]
        blue = max(0, b - r)
        cov = min(60, max(0, blue - 40)) * 255 // 60
        return (cov * a) // 255

    # 寻找一条可靠的实心丝带坐标，并确认中心 (0.5, 0.5) 镂空
    print("center (0.50, 0.50) alpha:", alpha_at(0.50, 0.50))
    for fx, fy in [(0.50, 0.27), (0.80, 0.50), (0.24, 0.50), (0.50, 0.72), (0.36, 0.25)]:
        print(f"probe ({fx:.2f}, {fy:.2f}) alpha:", alpha_at(fx, fy))

    # 生成模拟的 macOS 托盘模板预览图（黑字透明底，方便肉眼核验）
    tray = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    tp = tray.load()
    for y in range(h):
        for x in range(w):
            r, g, b, a = px[x, y]
            blue = max(0, b - r)
            cov = min(60, max(0, blue - 40)) * 255 // 60
            tp[x, y] = (0, 0, 0, (cov * a) // 255)
    return tray


if __name__ == "__main__":
    with tempfile.NamedTemporaryFile("w", suffix=".html", delete=False, encoding="utf-8") as f:
        f.write(build_html())
        html_path = f.name

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(
                executable_path="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
                headless=True,
            )
            page = browser.new_page(viewport={"width": 1200, "height": 2200}, device_scale_factor=1)
            page.goto("file://" + html_path, wait_until="networkidle")
            macos_path = os.path.join(HERE, "icon-macos.png")
            full_tmp = os.path.join(HERE, "_full_1024.png")
            page.locator("#macos").screenshot(path=macos_path, omit_background=True)
            page.locator("#full").screenshot(path=full_tmp, omit_background=True)
            browser.close()

        full = Image.open(full_tmp).convert("RGBA")
        icon512 = full.resize((512, 512), Image.LANCZOS)
        icon512.save(os.path.join(HERE, "icon.png"))
        write_ico(os.path.join(HERE, "icon.ico"), full)
        full.resize((300, 300), Image.LANCZOS).save(os.path.join(HERE, "app-logo.png"))
        os.remove(full_tmp)

        check_tray_alpha(icon512)
        print("已生成新版 icon-macos.png、icon.png、icon.ico、app-logo.png")
    finally:
        if os.path.exists(html_path):
            os.remove(html_path)
