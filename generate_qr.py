#!/usr/bin/env python3
"""Generate a PNG QR code for a URL."""

import argparse

import qrcode
from qrcode.constants import ERROR_CORRECT_H


DEFAULT_URL = "https://zoehamilton.web.app/"
DEFAULT_OUTPUT = "zoehamilton-qr.png"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "url",
        nargs="?",
        default=DEFAULT_URL,
        help=f"URL to encode (default: {DEFAULT_URL})",
    )
    parser.add_argument(
        "-o",
        "--output",
        default=DEFAULT_OUTPUT,
        help=f"output PNG path (default: {DEFAULT_OUTPUT})",
    )
    args = parser.parse_args()

    qr = qrcode.QRCode(
        version=None,
        error_correction=ERROR_CORRECT_H,
        box_size=10,
        border=4,
    )
    qr.add_data(args.url)
    qr.make(fit=True)
    qr.make_image(fill_color="black", back_color="white").save(args.output)
    print(f"QR code for {args.url} saved to {args.output}")


if __name__ == "__main__":
    main()
