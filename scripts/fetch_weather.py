#!/usr/bin/env python3
"""Fetch live station observations from the Estonian Weather Service
(ilmateenistus.ee) and write them to data/weather.json for the page.

The feed has no CORS headers, so browsers cannot read it directly; a
scheduled GitHub Action runs this script and commits the result.
The file is rewritten on every run so its "fetched" time shows the page
how recent the data is (the page hides weather older than one hour).
"""
import json
import sys
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path

URL = "https://www.ilmateenistus.ee/ilma_andmed/xml/observations.php"
OUT = Path(__file__).resolve().parent.parent / "data" / "weather.json"


def num(text):
    try:
        return float(text) if text not in (None, "") else None
    except ValueError:
        return None


def main():
    req = urllib.request.Request(URL, headers={"User-Agent": "lumekaart (GitHub Actions)"})
    with urllib.request.urlopen(req, timeout=30) as r:
        root = ET.fromstring(r.read())

    stations = []
    for s in root.findall("station"):
        f = {c.tag: (c.text or "").strip() for c in s}
        temp = num(f.get("airtemperature"))
        if temp is None:
            continue
        stations.append({
            "name": f.get("name", ""),
            "lat": num(f.get("latitude")),
            "lon": num(f.get("longitude")),
            "temp": temp,
            "wind": num(f.get("windspeed")),
            "gust": num(f.get("windspeedmax")),
            "phenomenon": f.get("phenomenon") or None,
        })
    if not stations:
        sys.exit("No stations with temperature in the feed; leaving the old file in place.")
    stations.sort(key=lambda x: x["name"])

    OUT.write_text(json.dumps({
        "source": URL,
        "fetched": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "stations": stations,
    }, ensure_ascii=False, separators=(",", ":")) + "\n")
    print(f"Wrote {len(stations)} stations.")


if __name__ == "__main__":
    main()
