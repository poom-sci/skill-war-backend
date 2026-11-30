# หลานดิจิทัล (Digital Grandchild) — Backend

Backend ตาม `digital-grandchild-prompts.md` เขียนด้วย Node.js + Express แบบ **config-driven**
ลำดับขั้นของ pipeline, กฎฉุกเฉิน, เกณฑ์ PM2.5/ความร้อน, การแปลงคำอ่าน, schema ของคำตอบ AI, prompt, ข้อความ error และข้อมูลผู้สูงอายุ อยู่ใน `config/` และ `prompts/` ทั้งหมด แก้พฤติกรรมได้โดยไม่ต้องแก้โค้ด

> ไม่มีคำตอบ AI ที่ hardcode คำตอบของยายทุกครั้งมาจาก LLM จริง ยกเว้น 2 กรณีที่เป็น **กฎความปลอดภัย** ไม่ใช่คำตอบ AI:
> (1) ตรวจเจอคำฉุกเฉิน → ข้อความบอกให้โทร 1669 จาก `config/rules/emergency.json` และ
> (2) LLM ล่มหรือตอบ JSON ผิด 2 ครั้ง → ข้อความ fallback จาก `config/app.json` ซึ่งแจ้งตรงๆ ว่า AI ตอบไม่ได้
> ทั้งสองกรณีมี `source` ในคำตอบ (`emergency_rule` / `fallback`) ส่วนคำตอบปกติเป็น `llm`

## วิธีรัน

```bash
cd digital-grandchild
npm install
cp .env.example .env      # ใส่ LLM_PROVIDER, LLM_API_KEY, LLM_MODEL
npm run check-config      # ตรวจ config ทั้งหมดโดยไม่เปิด server
npm start                 # http://localhost:3000
npm test                  # unit + API tests (ใช้ LLM ปลอมเฉพาะในเทสต์)
npm run eval              # test case กับ LLM จริง (evals/cases.json) ผลอยู่ที่ evals/results/latest.json
npm run eval -- --list    # ดูรายการ test case ทั้งหมด
npm run eval -- --only L06,F03   # รันเฉพาะบางข้อ
```

### Test case (evals)
`evals/cases.json` มี 45 เคส แบ่งเป็นกลุ่ม: `emergency` (กฎฉุกเฉิน), `elder_llm` (ยายพูด), `family_llm` (หลานพิมพ์), `input` (ข้อมูลผิด), `resilience` (เน็ต/LLM ล่ม)
แต่ละเคสระบุ input, สภาพอากาศ (`live` ข้อมูลจริง / `hot` / `cool` / `down`) และสิ่งที่ต้องเห็น เช่น ระดับความเสี่ยง, topics, คำที่ต้องมีหรือห้ามมี
`must` = ต้องผ่านก่อนเดโม, `should` = เป้าคุณภาพ ทุกคำตอบจาก LLM ยังถูกตรวจว่าไม่มีภาษาอังกฤษ ตัวเลข หรืออีโมจิในสิ่งที่ยายจะได้ยิน

ต้องใช้ Node 22 ขึ้นไป ถ้ายังไม่ตั้งค่า LLM server ยังเปิดได้ แต่ยายจะได้ยินข้อความ fallback

## โครงสร้าง

```
config/
  app.json              ค่าทั่วไป: port, timeout, limits, ข้อมูลยาย, ข้อความ UI/error, fallback
  pipelines.json        ลำดับ step ของแต่ละ pipeline  ← หัวใจของ config-driven
  rules/emergency.json  regex คำฉุกเฉิน + คำยกเว้น + ข้อความความปลอดภัย
  rules/environment.json URL Open-Meteo, เกณฑ์ PM2.5 และความร้อน, เกณฑ์ช่วงเวลาออกจากบ้าน
  rules/tts.json        คำแทนหน่วย/สัญลักษณ์, เบอร์ที่อ่านทีละตัว
  schemas/*.json        รูปแบบ JSON ที่ LLM ต้องตอบ (ใช้ validate)
prompts/                system prompt ชุด B (อ่านใหม่ทุก request แก้แล้วไม่ต้อง restart)
data/bma_services.json  ศูนย์บริการสาธารณสุข/ห้องเย็น กทม. (ต้องใส่ข้อมูลจริง)
src/
  server.js / app.js    Express, routes, request id, JSON log, error handler
  config.js             โหลด + ตรวจ config ตอนเริ่ม (ผิดแล้วไม่ยอมเปิด)
  pipeline/engine.js    ตัวรัน pipeline ตาม pipelines.json
  pipeline/steps.js     registry ของ step ทั้งหมด
  services/             store, environment, nearby, context, llm
  lib/                  thaiNumbers, validate, util
test/
```

## Pipeline engine ทำงานยังไง

`config/pipelines.json` เป็นรายการ step ตามลำดับ แต่ละ step อ้างชื่อใน `src/pipeline/steps.js` และรับค่าตั้งของตัวเองจาก config
step ใดตั้ง `ctx.halted = true` step ที่เหลือจะถูกข้าม ยกเว้น step ที่มี `"always": true` (เช่น `record_turn` เพื่อให้เคสฉุกเฉินลง timeline เสมอ)
ตอนเริ่ม server ระบบจะตรวจว่าทุก step, prompt, schema, fallback ที่อ้างถึงมีอยู่จริง

| step | ทำอะไร | ค่าที่ตั้งได้ |
|---|---|---|
| `preprocess` | ตัดช่องว่าง, จำกัดความยาว, ข้อความว่าง → ถามซ้ำ หรือ ปฏิเสธ | `max_chars`, `on_empty: reask\|reject` |
| `emergency_check` | จับคำฉุกเฉินด้วย regex **ก่อน** เรียก LLM ถ้าเจอ → ตอบ 1669, `urgent`, หยุด pipeline | `rules/emergency.json` |
| `build_context` | รวม CONTEXT: ข้อมูลยาย, เวลา กทม., PM2.5/ความร้อน, ช่วงเวลาที่ปลอดภัยกว่า, ศูนย์ใกล้สุด, ยา, 5 turn ล่าสุด | `context.*` ใน app.json |
| `llm_json` | เรียก LLM 1 ครั้ง → parse JSON → validate ด้วย schema → ผิดลองใหม่ 1 ครั้ง → ยังผิดใช้ fallback หรือคืน error | `prompt`, `schema`, `retries`, `on_failure`, `fallback` |
| `thai_speech` | แปลงตัวเลข/เวลา/หน่วยใน `elder_speech` เป็นคำอ่าน | `field`, `rules/tts.json` |
| `apply_medication` | ถ้า `medication_taken: true` → ติ๊กยามื้อที่ยังไม่กินและใกล้เวลาตอนนี้ที่สุด | – |
| `apply_reminder` | ถ้าหลานสั่งเตือนยาใหม่ → เพิ่มในตารางยา (ถ้ายังไม่มี) | – |
| `record_turn` | บันทึกลง timeline | `kind`, `always` |

### Flow 1: ยายพูด (`POST /api/elder/speak`)

```
transcript ─► preprocess ─► emergency_check ──(เจอ)──► ข้อความ 1669 + urgent ─► record_turn
                                  │(ไม่เจอ)
                                  ▼
                           build_context ─► llm_json(elder_system.md) ─► thai_speech ─► apply_medication ─► record_turn
                                                 │ JSON ผิด → retry 1 ครั้ง → fallback
```

### Flow 2: หลานพิมพ์ (`POST /api/family/send`)

```
text ─► preprocess ─► build_context ─► llm_json(family_rewrite_system.md) ─► thai_speech ─► apply_reminder ─► record_turn
                                            │ ผิด 2 ครั้ง → 503 ข้อความไทย (ไม่ส่งอะไรถึงยาย)
```
หน้ายาย poll `GET /api/state?since=<latest_seq>` แล้วพูด `elder_outbox` ที่ได้มา

## Services

| service | ไฟล์ | หน้าที่ |
|---|---|---|
| Store | `services/store.js` | เก็บในหน่วยความจำ: ข้อมูลยาย, ตารางยา + สถานะกินวันนี้, timeline (หายเมื่อ restart) |
| Environment | `services/environment.js` | Open-Meteo forecast + air quality (ขอพร้อมกัน), cache 10 นาที, จัดระดับ PM2.5/ความร้อนตามเกณฑ์ไทย, หาช่วง 2 ชั่วโมงที่ร้อน/ฝุ่นน้อยที่สุดที่เหลือของวันจาก hourly forecast ล่มแล้วคืน `null` (cache ความล้มเหลว 60 วินาที) |
| Nearby | `services/nearby.js` | โหลด `bma_services.json`, ข้ามแถวที่ไม่มี `source`, หาศูนย์ใกล้สุด 2 แห่งด้วย haversine |
| Context | `services/context.js` | ประกอบ CONTEXT ส่งให้ LLM พร้อม `environment_available` และ `advice_flags` |
| LLM | `services/llm.js` | interface เดียว `complete({system, user})` รองรับ `openai` (ทุกเจ้าที่ใช้ API แบบ OpenAI) และ `anthropic` timeout 15 วินาที |
| Thai speech | `lib/thaiNumbers.js` | 37.5 → สามสิบเจ็ดจุดห้า, 9:00 → เก้าโมงเช้า, 19:00 → หนึ่งทุ่ม, 1669 → หนึ่งหกหกเก้า, °C → องศา, PM2.5 → พีเอ็มสองจุดห้า |
| Validate | `lib/validate.js` | ตรวจ JSON ตาม schema และตัด field ที่เกินออก |
| Logger | `logger.js` | JSON log บรรทัดละ 1 object พร้อม `request_id` ไม่ log ข้อความที่ยายพูดโดยค่าเริ่มต้น (`log.include_text`) |

## API

| method | path | ใช้ทำอะไร |
|---|---|---|
| GET | `/api/health` | สถานะ server, LLM พร้อมไหม, โหลดศูนย์บริการได้กี่แห่ง |
| GET | `/api/ui-config` | disclaimer, ป้ายระดับความเสี่ยง, ระยะ polling |
| GET | `/api/state?since=N` | การ์ดวันนี้ (PM2.5, ความร้อน, ยา), timeline, ข้อความที่ยายต้องฟัง (`elder_outbox`), `latest_seq` |
| POST | `/api/elder/speak` | `{transcript}` → `{elder_speech, family_summary, risk_level, topics, suggested_action, medication_taken, source}` |
| POST | `/api/family/send` | `{text}` → `{elder_speech, intent, sets_medication_reminder, source, medication_added}` |
| PUT | `/api/medications` | `{medications:[{name, time:"HH:MM", note?}]}` |
| POST | `/api/demo/reset` | ล้างข้อมูล demo |

ทุก endpoint รับ `elder_id` ได้ (ไม่ส่งจะใช้ `default_elder_id`) error ทุกแบบตอบเป็น `{error: "<ข้อความไทย>"}` ไม่มี raw error

ถ้ามีโฟลเดอร์ `public/` server จะเสิร์ฟหน้าเว็บนั้นที่ `/`, `/elder`, `/family`

## แหล่งข้อมูล

- สภาพอากาศ: [Open-Meteo Forecast API](https://open-meteo.com/en/docs) (`apparent_temperature`, `temperature_2m`, `relative_humidity_2m`)
- คุณภาพอากาศ: [Open-Meteo Air Quality API](https://open-meteo.com/en/docs/air-quality-api) (`pm2_5`)
- ศูนย์บริการสาธารณสุข กทม. 69 แห่ง: [ข้อมูลศูนย์บริการสาธารณสุข สำนักอนามัย](https://data.bangkok.go.th/dataset/phc_2025) (data.bangkok.go.th, สัญญาอนุญาต CC Non-Commercial) แปลงด้วย `python3 scripts/import_bma_health_centers.py <ไฟล์ csv>` ทุกแถวใน `data/bma_services.json` มี `source`
- ยังไม่มีข้อมูลห้องเย็น (cooling center) เพราะไม่พบชุดข้อมูลบน data.bangkok.go.th

## ดูขั้นตอนของแต่ละรอบ (trace)
คำตอบของ `/api/elder/speak` และ `/api/family/send` มี `trace` ให้หน้าเว็บโชว์ว่ารอบนี้ผ่านขั้นไหน ใช้เวลาเท่าไหร่ เรียก LLM กี่ครั้ง กฎไหนทำงาน และใช้ข้อมูลอะไร เช่น
`preprocess → emergency_check → build_context → detect_flags → llm_json → thai_speech → apply_medication → record_turn`, `llm_calls: 1`, `flags: ["medicine_dose_question"]`, `nearby_services: ["ศูนย์บริการสาธารณสุข 24 บางเขน (0.4 กม.)", ...]`

## ขยายระบบ

- **เพิ่ม/สลับ step:** แก้ `config/pipelines.json` ถ้าต้องการ step ใหม่ เพิ่มฟังก์ชันใน `steps.js`
- **เพิ่มคำฉุกเฉิน:** เพิ่ม regex ใน `rules/emergency.json`
- **เปลี่ยน LLM:** แก้ `.env` หรือเพิ่ม provider ใน `PROVIDERS` ของ `services/llm.js`
- **เพิ่มผู้สูงอายุ:** เพิ่มใน `elders` ของ `app.json`
