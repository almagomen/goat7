import argparse
import pathlib
import re
import time

from playwright.sync_api import sync_playwright


def wait_for_code(path: pathlib.Path, email: str, timeout: float = 15.0) -> str:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if path.is_file():
            for line in reversed(path.read_text(encoding="utf-8").strip().splitlines()):
                parts = line.split()
                if len(parts) >= 3 and parts[1] == email:
                    return parts[2]
        time.sleep(0.2)
    raise SystemExit(f"sin código para {email} en {path}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Completa el login web del .exe original contra el clon.")
    parser.add_argument("url", help="URL /autorizar-app o /register que abrió el .exe")
    parser.add_argument("port", type=int, help="puerto loopback del callback del .exe")
    parser.add_argument("code_file", type=pathlib.Path, help="archivo donde el micro escribe los códigos")
    parser.add_argument("--email", default="demo@silver5.local")
    parser.add_argument("--password", default="demo1234")
    parser.add_argument("--register", action="store_true", help="completar /register en vez de login")
    parser.add_argument("--headed", action="store_true")
    args = parser.parse_args()

    with sync_playwright() as playwright:
        try:
            browser = playwright.chromium.launch(channel="chrome", headless=not args.headed)
        except Exception:
            browser = playwright.chromium.launch(headless=not args.headed)
        page = browser.new_page()
        page.goto(args.url, wait_until="domcontentloaded")

        if args.register:
            page.fill("#firstName", "Flow")
            page.fill("#lastName", "Test")
            page.fill("#email", args.email)
            page.fill("#password", args.password)
            page.fill("#country", "VE")
            page.fill("#phone", "+580000000000")
            page.click("#regBtn")
            page.wait_for_selector("#auth", state="visible", timeout=15000)
        else:
            page.fill("#email", args.email)
            page.fill("#password", args.password)
            page.click("#loginBtn")
            page.wait_for_selector("#auth", state="visible", timeout=15000)

        page.click("#sendBtn")
        page.wait_for_selector("#sent", state="visible", timeout=15000)
        code = wait_for_code(args.code_file, args.email)

        page.fill("#code", code)
        page.click("#authBtn")
        page.wait_for_url(
            re.compile(r"http://127\.0\.0\.1:" + re.escape(str(args.port)) + r"/callback\?"),
            timeout=20000,
        )
        print("callback:", page.url)
        print("body:", " ".join(page.inner_text("body").split()))
        browser.close()


if __name__ == "__main__":
    main()
