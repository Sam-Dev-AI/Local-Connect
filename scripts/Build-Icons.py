from pathlib import Path

from PIL import Image, ImageDraw

target = Path(__file__).resolve().parents[1] / "apps/web/public"
for edge in (192, 512):
    image = Image.new("RGB", (edge, edge), "#163332")
    pen = ImageDraw.Draw(image)
    for arrow in [[(53, 77), (136, 77)], [(114, 55), (136, 77), (114, 99)],
                  [(139, 115), (56, 115)], [(78, 93), (56, 115), (78, 137)]]:
        pen.line([(round(x * edge / 192), round(y * edge / 192)) for x, y in arrow],
                 fill="#6ce0c3", width=round(10 * edge / 192), joint="curve")
    image.save(target / f"icon-{edge}.png")
