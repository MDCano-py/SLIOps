"""Small, local-only PDF renderer for the disposable preview on hosts without Poppler."""

import sys
from pathlib import Path


def main():
    import pypdfium2

    # Called by preview_page with the same single-page options as pdftoppm.
    args = sys.argv[1:]
    if args != ["-f", args[1], "-l", args[1], "-scale-to", "1200", "-singlefile", "-png", args[-2], args[-1]]:
        raise ValueError("Expected single-page preview")
    with pypdfium2.PdfDocument(args[-2]) as doc:
        page = doc[int(args[1]) - 1]
        scale = 1199 / max(page.get_size())
        page.render(scale=scale).to_pil().save(Path(args[-1]).with_suffix(".png"))


if __name__ == "__main__":
    main()
