"""Solsat AI x Inclusive Design: rooftop solar check for Bangkok small businesses.

Pipeline: satellite image + NASA irradiance -> YOLO roof segmentation + shadow
analysis -> energy/finance model -> plain-Thai explanation (Bedrock, template fallback).
Values marked MOCK in the response are fixed assumptions, not real quotes.
"""
from typing import Optional
import base64
import hashlib
import json
import math
import os
from pathlib import Path

import cv2
import httpx
import numpy as np
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

ROOT = Path(__file__).parent
CACHE = ROOT / "cache"
CACHE.mkdir(exist_ok=True)
FRONTEND = ROOT.parent / "frontend"

IMG_PX = 640
GROUND_M = 100.0  # ground width of the image in metres
M_PER_PX = GROUND_M / IMG_PX

# ---- MOCK assumptions (shown to the judges in the UI) ----
ASSUMPTIONS = {
    "install_cost_thb_per_kwp": 28000,   # MOCK
    "tariff_thb_per_kwh": 4.2,           # MOCK (small business daytime rate)
    "self_use_ratio": 0.85,              # MOCK
    "loan_rate_pct": 4.5,                # MOCK (Green SME loan)
    "loan_years": 7,                     # MOCK
    "m2_per_kwp": 6.0,
    "performance_ratio": 0.78,
    "usable_factor": 0.7,                # walkways, tanks, A/C units, edge setback
    "grid_kg_co2_per_kwh": 0.5,
}
MOCK_KEYS = ["install_cost_thb_per_kwp", "tariff_thb_per_kwh", "self_use_ratio", "loan_rate_pct"]

PRESETS = [
    {"id": "banthattong", "name": "ร้านตึกแถว ย่านบรรทัดทอง", "lat": 13.74585, "lng": 100.52390},
    {"id": "ramkhamhaeng", "name": "ร้านอาหาร ย่านรามคำแหง", "lat": 13.75590, "lng": 100.60280},
    {"id": "bangna", "name": "อู่ซ่อมรถ ย่านบางนา", "lat": 13.66810, "lng": 100.60420},
]

app = FastAPI(title="Solsat AI - Inclusive Rooftop Solar")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])

_model = None


def model():
    global _model
    if _model is None:
        from ultralytics import YOLO
        _model = YOLO(str(ROOT / "models" / "roof_whole.pt"))
    return _model


class AnalyzeIn(BaseModel):
    lat: float = Field(ge=13.4, le=14.0)
    lng: float = Field(ge=100.3, le=100.95)
    monthly_bill_thb: Optional[float] = Field(default=None, ge=0, le=10_000_000)


# ---------- 1. pre-processing ----------
def fetch_satellite(lat: float, lng: float) -> np.ndarray:
    key = hashlib.md5(f"{lat:.6f},{lng:.6f}".encode()).hexdigest()
    f = CACHE / f"{key}.jpg"
    if f.exists():
        return cv2.imread(str(f))
    R = 6378137.0
    cx = math.radians(lng) * R
    cy = math.log(math.tan(math.pi / 4 + math.radians(lat) / 2)) * R
    half = GROUND_M / 2 / math.cos(math.radians(lat))
    bbox = f"{cx-half},{cy-half},{cx+half},{cy+half}"
    url = (
        "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/export"
        f"?bbox={bbox}&bboxSR=3857&imageSR=3857&size={IMG_PX},{IMG_PX}&format=jpg&f=image"
    )
    try:
        r = httpx.get(url, timeout=15)
        r.raise_for_status()
    except Exception as e:
        raise HTTPException(502, f"ดึงภาพดาวเทียมไม่สำเร็จ: {e}")
    arr = cv2.imdecode(np.frombuffer(r.content, np.uint8), cv2.IMREAD_COLOR)
    if arr is None:
        raise HTTPException(502, "ภาพดาวเทียมไม่ถูกต้อง")
    f.write_bytes(r.content)
    return arr


def fetch_irradiance(lat: float, lng: float) -> tuple[float, str]:
    """Peak sun hours per day (kWh/m2/day) from NASA POWER, fallback to a Bangkok average."""
    f = CACHE / f"nasa_{lat:.2f}_{lng:.2f}.json"
    try:
        if f.exists():
            return json.loads(f.read_text())["v"], "NASA POWER (cached)"
        r = httpx.get(
            "https://power.larc.nasa.gov/api/temporal/climatology/point",
            params={"parameters": "ALLSKY_SFC_SW_DWN", "community": "RE",
                    "longitude": lng, "latitude": lat, "format": "JSON"},
            timeout=8,
        )
        v = float(r.json()["properties"]["parameter"]["ALLSKY_SFC_SW_DWN"]["ANN"])
        f.write_text(json.dumps({"v": v}))
        return v, "NASA POWER"
    except Exception:
        return 5.1, "ค่าเฉลี่ย กทม. (fallback)"


# ---------- 2. core AI ----------
def segment_roof(img: np.ndarray):
    res = model().predict(img, conf=0.25, verbose=False)[0]
    if res.masks is None or len(res.masks.xy) == 0:
        raise HTTPException(422, "ไม่พบหลังคาบริเวณนี้ ลองขยับหมุดไปกลางหลังคา")
    h, w = img.shape[:2]
    c = (w / 2, h / 2)
    best, best_d = None, 1e9
    for i, poly in enumerate(res.masks.xy):
        if len(poly) < 3:
            continue
        pts = poly.astype(np.float32)
        d = cv2.pointPolygonTest(pts.reshape(-1, 1, 2), c, True)  # >0 inside
        dist = -d if d > 0 else -d + 1000  # prefer containing polygons
        if dist < best_d:
            best, best_d = (pts, float(res.boxes.conf[i])), dist
    if best is None or best_d > 1000 + 60:
        raise HTTPException(422, "ไม่พบหลังคาใกล้หมุด ลองขยับหมุดไปกลางหลังคา")
    pts, conf = best
    mask = np.zeros((h, w), np.uint8)
    cv2.fillPoly(mask, [pts.astype(np.int32)], 255)
    return mask, pts, conf


def shade_analysis(img: np.ndarray, roof: np.ndarray):
    """Pixels much darker than the roof median are treated as shadow (from neighbouring buildings)."""
    lab = cv2.cvtColor(img, cv2.COLOR_BGR2LAB)
    L = cv2.GaussianBlur(lab[:, :, 0], (5, 5), 0).astype(np.float32)
    vals = L[roof > 0]
    med = float(np.median(vals))
    shadow = ((L < med * 0.62) & (roof > 0)).astype(np.uint8) * 255
    shadow = cv2.morphologyEx(shadow, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    return shadow


def render_overlay(img, roof, shadow, pts):
    """Colour-blind safe: blue = good sun, orange = shaded/unusable, plus hatching and a dashed outline."""
    out = img.copy()
    good = cv2.bitwise_and(roof, cv2.bitwise_not(shadow))
    blue, orange = (219, 144, 30), (0, 140, 255)  # BGR: #1E90DB, #FF8C00
    layer = out.copy()
    layer[good > 0] = blue
    layer[shadow > 0] = orange
    out = cv2.addWeighted(layer, 0.55, out, 0.45, 0)
    # hatch the shaded area with diagonal lines so it is readable without colour
    ys, xs = np.nonzero(shadow)
    hatch = ((xs + ys) % 10 < 2)
    out[ys[hatch], xs[hatch]] = (255, 255, 255)
    # dashed outline
    p = pts.astype(np.int32)
    for a, b in zip(p, np.roll(p, -1, axis=0)):
        n = max(int(np.hypot(*(b - a)) // 10), 1)
        for k in range(0, n, 2):
            s = a + (b - a) * k / n
            e = a + (b - a) * min(k + 1, n) / n
            cv2.line(out, tuple(s.astype(int)), tuple(e.astype(int)), (255, 255, 255), 3)
            cv2.line(out, tuple(s.astype(int)), tuple(e.astype(int)), (0, 0, 0), 1)
    return out


def energy_model(usable_m2: float, psh: float, bill: Optional[float]):
    a = ASSUMPTIONS
    kwp = usable_m2 / a["m2_per_kwp"]
    kwh_year = kwp * psh * 365 * a["performance_ratio"]
    saving_year = kwh_year * a["self_use_ratio"] * a["tariff_thb_per_kwh"]
    cost = kwp * a["install_cost_thb_per_kwp"]
    payback = cost / saving_year if saving_year > 0 else None
    r = a["loan_rate_pct"] / 100 / 12
    n = a["loan_years"] * 12
    pmt = cost * r / (1 - (1 + r) ** -n) if cost > 0 else 0
    out = {
        "system_kwp": round(kwp, 1),
        "kwh_year": round(kwh_year),
        "saving_month_thb": round(saving_year / 12),
        "saving_year_thb": round(saving_year),
        "cost_thb": round(cost, -3),
        "payback_years": round(payback, 1) if payback else None,
        "loan_payment_month_thb": round(pmt),
        "co2_kg_year": round(kwh_year * a["grid_kg_co2_per_kwh"]),
        "trees_equiv": round(kwh_year * a["grid_kg_co2_per_kwh"] / 21),
        "coffee_per_day": round(saving_year / 365 / 60),
    }
    out["loan_covered_by_saving"] = out["loan_payment_month_thb"] <= out["saving_month_thb"]
    if bill:
        out["bill_cut_pct"] = min(100, round(out["saving_month_thb"] / bill * 100))
    return out


# ---------- 3. inclusive layer ----------
def plain_thai(e: dict, usable_m2: float, shade_pct: int):
    py = e["payback_years"]
    y = int(py) if py else 0
    mo = round((py - y) * 12) if py else 0
    verdict = "คุ้มค่า" if py and py <= 7 else ("พอพิจารณาได้" if py and py <= 10 else "ยังไม่คุ้มนัก")
    lines = [
        f"หลังคาของคุณวางแผงโซลาร์ได้ประมาณ {round(usable_m2)} ตารางเมตร",
        f"ติดแล้วประหยัดค่าไฟประมาณเดือนละ {e['saving_month_thb']:,} บาท",
        f"เทียบเท่ากาแฟประมาณ {e['coffee_per_day']} แก้วต่อวัน",
        f"คืนทุนในประมาณ {y} ปี {mo} เดือน ผลสรุป: {verdict}",
    ]
    if e["loan_covered_by_saving"]:
        lines.append(f"ถ้ากู้ผ่อนเดือนละ {e['loan_payment_month_thb']:,} บาท เงินที่ประหยัดได้จ่ายค่างวดได้พอดี")
    if shade_pct > 25:
        lines.append(f"หลังคามีเงาบังประมาณ {shade_pct}% จึงหักพื้นที่ส่วนนี้ออกแล้ว")
    return lines


def llm_explain(e: dict, usable_m2: float, shade_pct: int, fallback: list[str]):
    """Bedrock Claude rewrites engineering numbers for low-tech-literacy owners. Falls back to template."""
    model_id = os.getenv("BEDROCK_MODEL_ID")
    if not model_id:
        return fallback, "template"
    try:
        import boto3
        client = boto3.client("bedrock-runtime", region_name=os.getenv("AWS_REGION", "us-east-1"))
        prompt = (
            "คุณคือผู้ช่วยที่อธิบายผลประเมินโซลาร์เซลล์ให้เจ้าของร้านอายุ 60 ปีที่ไม่ถนัดเทคโนโลยีฟัง "
            "ใช้ภาษาไทยง่ายๆ ห้ามใช้ศัพท์เทคนิค (kWp, inverter, ROI) ตอบ 4-5 บรรทัดสั้นๆ ขึ้นต้นด้วยข้อสรุปว่าคุ้มหรือไม่ "
            "ใช้เฉพาะตัวเลขที่ให้ ห้ามแต่งตัวเลขเพิ่ม\n"
            f"ข้อมูล: พื้นที่ติดตั้ง {round(usable_m2)} ตร.ม., เงาบัง {shade_pct}%, {json.dumps(e, ensure_ascii=False)}"
        )
        r = client.converse(
            modelId=model_id,
            messages=[{"role": "user", "content": [{"text": prompt}]}],
            inferenceConfig={"maxTokens": 400, "temperature": 0.2},
        )
        text = r["output"]["message"]["content"][0]["text"]
        return [l.strip() for l in text.splitlines() if l.strip()], "bedrock"
    except Exception:
        return fallback, "template"


def b64(img: np.ndarray) -> str:
    ok, buf = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 85])
    return "data:image/jpeg;base64," + base64.b64encode(buf).decode()


# ---------- API ----------
@app.get("/api/presets")
def presets():
    return PRESETS


@app.post("/api/analyze")
def analyze(body: AnalyzeIn):
    img = fetch_satellite(body.lat, body.lng)
    psh, irr_src = fetch_irradiance(body.lat, body.lng)
    roof, pts, conf = segment_roof(img)
    shadow = shade_analysis(img, roof)
    roof_px, shadow_px = int((roof > 0).sum()), int((shadow > 0).sum())
    roof_m2 = roof_px * M_PER_PX ** 2
    shade_pct = round(shadow_px / max(roof_px, 1) * 100)
    usable_m2 = (roof_px - shadow_px) * M_PER_PX ** 2 * ASSUMPTIONS["usable_factor"]
    if usable_m2 < 8:
        raise HTTPException(422, "หลังคานี้เล็กหรือมีเงาบังมากเกินไปสำหรับติดโซลาร์")
    e = energy_model(usable_m2, psh, body.monthly_bill_thb)
    fallback = plain_thai(e, usable_m2, shade_pct)
    lines, llm = llm_explain(e, usable_m2, shade_pct, fallback)
    return {
        "image": b64(img),
        "overlay": b64(render_overlay(img, roof, shadow, pts)),
        "roof_m2": round(roof_m2),
        "usable_m2": round(usable_m2),
        "shade_pct": shade_pct,
        "model_confidence": round(conf, 2),
        "irradiance_kwh_m2_day": round(psh, 2),
        "irradiance_source": irr_src,
        "numbers": e,
        "plain_text": lines,
        "text_engine": llm,
        "assumptions": ASSUMPTIONS,
        "mock_keys": MOCK_KEYS,
    }


@app.get("/api/health")
def health():
    return {"ok": True}


if FRONTEND.exists():
    app.mount("/", StaticFiles(directory=FRONTEND, html=True), name="web")
