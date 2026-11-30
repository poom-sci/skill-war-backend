"""Convert the BMA Health Department CSV (data.bangkok.go.th, dataset phc_2025) into data/bma_services.json.

Usage: python3 scripts/import_bma_health_centers.py <downloaded.csv>
Download: https://data.bangkok.go.th/dataset/phc_2025
"""
import csv
import json
import sys
from pathlib import Path

DATASET_URL = "https://data.bangkok.go.th/dataset/phc_2025"
SOURCE = f"สำนักอนามัย กรุงเทพมหานคร, ชุดข้อมูล 'ข้อมูลศูนย์บริการสาธารณสุข สำนักอนามัย' {DATASET_URL} (CC Non-Commercial)"
# Rough Bangkok bounding box: rows outside it are treated as bad coordinates and skipped.
LAT, LON = (13.45, 14.0), (100.3, 100.95)

src = Path(sys.argv[1])
out = Path(__file__).resolve().parent.parent / "data" / "bma_services.json"
rows, skipped = [], []
for r in csv.DictReader(src.open(encoding="utf-8-sig")):
    name = (r.get("HCName") or "").strip()
    try:
        lat, lon = float(r["Latitude"]), float(r["longitude"])
    except (KeyError, ValueError):
        skipped.append(name or "?")
        continue
    if not (LAT[0] <= lat <= LAT[1] and LON[0] <= lon <= LON[1]) or not name:
        skipped.append(name or "?")
        continue
    rows.append({
        "name": name,
        "type": "health_center",
        "lat": lat,
        "lon": lon,
        "address": " ".join((r.get("Address") or "").split()),
        "district": (r.get("DNmae") or "").strip(),
        "phone": " ".join((r.get("ContactNumber") or "").split()),
        "code": (r.get("HCCode") or "").strip(),
        "source": SOURCE,
    })

out.write_text(json.dumps(rows, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
print(f"wrote {len(rows)} rows to {out}; skipped {len(skipped)}: {skipped}")
